/**
 * Oracle SQL Developer connection import/export.
 *
 * SQL Developer's modern export is a JSON document:
 *
 *   { "connections": [ { "info": { "user": "…", "password": "…", … },
 *                         "name": "…", "type": "jdbc" } ] }
 *
 * Older releases exported the same information as JNDI XML
 * (`<References><Reference><RefAddresses><StringRefAddr>…`).
 * Passwords are either absent, plain text (very old / hand-made files), or
 * encrypted with an export key.  See `sqlDevCrypto.ts` for the formats.
 *
 * Keep this format support clean-room: no decompiled or proprietary Oracle
 * code (see CONTRIBUTING.md).
 */

import type { ConnectionProfile } from "../types";
import {
  buildExportChecksum,
  decryptSelfContainedSecret,
  decryptSqlDevSecret,
  encryptSqlDevSecret,
  verifyExportChecksum,
} from "./sqlDevCrypto";

export type PasswordState = "none" | "encrypted" | "ok" | "invalid";

export interface SqlDevConnection {
  name: string;
  user: string;
  host: string;
  port: number;
  /** Service name, SID descriptor, TNS alias, or full connect descriptor. */
  database: string;
  password: string;
  passwordState: PasswordState;
  warnings: string[];
}

export interface SqlDevParseResult {
  format: "json" | "xml";
  connections: SqlDevConnection[];
  /** Non-Oracle entries that were ignored. */
  skipped: number;
  /** At least one password needs the export key. */
  needsKey: boolean;
  /** `true` = checksum matched, `false` = wrong key, `null` = no checksum. */
  keyValid: boolean | null;
  keyError: string | null;
}

interface RawConnection {
  name: string;
  info: Record<string, string>;
  warnings: string[];
}

function toStr(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : String(value);
}

function collectInfo(source: unknown): Record<string, string> {
  const info: Record<string, string> = {};
  if (source && typeof source === "object" && !Array.isArray(source)) {
    for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        info[key] = toStr(value);
      }
    }
  }
  return info;
}

function parseJsonConnections(parsed: unknown): RawConnection[] {
  let entries: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    entries = parsed;
  } else if (parsed && typeof parsed === "object") {
    const connections = (parsed as Record<string, unknown>).connections;
    if (Array.isArray(connections)) entries = connections;
    else if (connections && typeof connections === "object") entries = Object.values(connections as Record<string, unknown>);
  }
  if (!entries) {
    throw new Error("Not an Oracle SQL Developer connections file — expected a JSON object with a \"connections\" array.");
  }

  return entries.map((entry) => {
    const obj = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const infoSource = obj.info && typeof obj.info === "object" ? obj.info : obj;
    const info = collectInfo(infoSource);
    const name = toStr(obj.name) || info.ConnName || "Imported connection";
    return { name, info, warnings: [] };
  });
}

function parseXmlConnections(text: string): RawConnection[] {
  if (typeof DOMParser === "undefined") {
    throw new Error("XML import requires a browser/WebView environment.");
  }
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const parserError = doc.getElementsByTagName("parsererror")[0];
  if (parserError) throw new Error(`Invalid XML: ${parserError.textContent?.trim() || "parse error"}`);

  const references = Array.from(doc.getElementsByTagNameNS("*", "Reference"));
  const nodes = references.length > 0 ? references : Array.from(doc.getElementsByTagName("Reference"));
  if (nodes.length === 0) {
    throw new Error("Not an Oracle SQL Developer connections file — no <Reference> entries found.");
  }

  return nodes.map((node) => {
    const info: Record<string, string> = {};
    const addrs = Array.from(node.getElementsByTagNameNS("*", "StringRefAddr"));
    for (const addr of addrs.length > 0 ? addrs : Array.from(node.getElementsByTagName("StringRefAddr"))) {
      const key = addr.getAttribute("addrType");
      if (!key) continue;
      const contents = addr.getElementsByTagNameNS("*", "Contents")[0] ?? addr.getElementsByTagName("Contents")[0];
      info[key] = contents?.textContent ?? "";
    }
    const name = node.getAttribute("name") || info.ConnName || "Imported connection";
    return { name, info, warnings: [] };
  });
}

function parseRaw(text: string): { format: "json" | "xml"; rows: RawConnection[] } {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("The selected file is empty.");
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      throw new Error(`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    return { format: "json", rows: parseJsonConnections(parsed) };
  }
  if (trimmed.startsWith("<")) {
    return { format: "xml", rows: parseXmlConnections(trimmed) };
  }
  throw new Error("Unknown file format — choose a SQL Developer .json or .xml export.");
}

function isOracle(info: Record<string, string>): boolean {
  const type = (info.OracleConnectionType ?? "").trim().toUpperCase();
  const subtype = (info.subtype ?? "").trim().toLowerCase();
  const raptor = (info.RaptorConnectionType ?? "").trim().toLowerCase();
  const driver = (info.driver ?? "").trim().toLowerCase();
  const url = (info.customUrl ?? "").trim().toLowerCase();
  return (
    type !== "" ||
    subtype === "orajdbc" ||
    raptor === "oracle" ||
    driver.includes("oracle") ||
    url.startsWith("jdbc:oracle")
  );
}

interface ConnectParts {
  host?: string;
  port?: number;
  service?: string;
  sid?: string;
  descriptor?: string;
  alias?: string;
}

/** Parse a SQL Developer `customUrl` (JDBC URL / easy-connect / descriptor). */
function parseJdbcUrl(raw: string): ConnectParts {
  let value = raw.trim();
  if (!value) return {};

  const jdbc = value.match(/^jdbc:oracle:(?:thin|oci8?):@/i);
  if (jdbc) value = value.slice(jdbc[0].length);
  if (value.startsWith("@")) value = value.slice(1);
  if (value.startsWith("(")) return { descriptor: value };
  if (value.startsWith("//")) value = value.slice(2);

  const slash = value.indexOf("/");
  let hostPort = value;
  let service: string | undefined;
  if (slash >= 0) {
    hostPort = value.slice(0, slash);
    service = value.slice(slash + 1).split("?")[0];
  }

  const parts = hostPort.split(":");
  if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
    const host = parts[0];
    const port = Number(parts[1]);
    if (parts.length >= 3 && !service) return { host, port, sid: parts.slice(2).join(":") };
    return { host, port, service };
  }
  if (service) return { service };
  return { alias: value };
}

function sidDescriptor(host: string, port: number, sid: string): string {
  return `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${host || "localhost"})(PORT=${port || 1521}))(CONNECT_DATA=(SID=${sid})))`;
}

function looksLikeConnectString(database: string): boolean {
  const db = database.trim();
  return db.startsWith("(") || db.startsWith("//") || db.includes(":");
}

function rawToConnection(row: RawConnection, password: string, state: PasswordState): SqlDevConnection {
  const info = row.info;
  const parsed = parseJdbcUrl(info.customUrl ?? "");
  const warnings = [...row.warnings];

  let host = (info.hostname ?? "").trim() || parsed.host || "";
  let port = Number.parseInt(info.port ?? "", 10);
  if (!Number.isFinite(port) || port <= 0) port = parsed.port && parsed.port > 0 ? parsed.port : 1521;

  const serviceName = (info.serviceName ?? "").trim();
  const sid = (info.sid ?? "").trim() || parsed.sid || "";
  let database = "";

  if (parsed.descriptor) {
    database = parsed.descriptor;
  } else if (serviceName) {
    database = serviceName;
  } else if (parsed.service) {
    database = parsed.service;
  } else if (sid) {
    database = sidDescriptor(host, port, sid);
  } else if (parsed.alias) {
    database = parsed.alias;
    warnings.push(
      "TNS alias imported as-is. The pure-Rust Oracle driver does not read tnsnames.ora — paste a full (DESCRIPTION=…) string if connecting fails.",
    );
  } else {
    const alias = (info.TNSName ?? info.networkAlias ?? info.alias ?? "").trim();
    if (alias) {
      database = alias;
      warnings.push("TNS alias imported as-is; paste a full (DESCRIPTION=…) string if connecting fails.");
    }
  }

  if (!database) warnings.push("No service name or connect string found — set the Service field before connecting.");

  return {
    name: info.ConnName?.trim() || row.name || "Imported connection",
    user: (info.user ?? "").trim(),
    host,
    port,
    database,
    password,
    passwordState: state,
    warnings,
  };
}

/**
 * Parse a SQL Developer export and, when `key` is supplied, decrypt passwords.
 * Calling this again with a key is safe/cheap enough for a dialog; derived
 * PBKDF2 keys are memoized in `sqlDevCrypto.ts`.
 */
export async function parseSqlDeveloperConnections(text: string, key = ""): Promise<SqlDevParseResult> {
  const { format, rows } = parseRaw(text);
  const connections: SqlDevConnection[] = [];
  let skipped = 0;
  let needsKey = false;
  let checkedKeys = 0;
  let keyValid: boolean | null = null;
  let keyError: string | null = null;

  for (const row of rows) {
    if (!isOracle(row.info)) {
      skipped++;
      continue;
    }

    const rawPassword = row.info.password ?? "";
    const mode = (row.info.ExportPasswordMode ?? "").trim();
    const checksum = (row.info.ExportKeyChecksum ?? "").trim();
    const externallyEncrypted = rawPassword !== "" && (mode.toLowerCase() === "key" || checksum !== "");

    if (rawPassword === "") {
      connections.push(rawToConnection(row, "", "none"));
      continue;
    }

    if (externallyEncrypted) {
      needsKey = true;
      if (!key) {
        connections.push(rawToConnection(row, "", "encrypted"));
        continue;
      }

      if (checksum) {
        const valid = await verifyExportChecksum(checksum, key);
        if (valid !== null) {
          checkedKeys++;
          if (!valid) {
            keyValid = false;
            keyError = "Invalid encryption key — the SQL Developer checksum did not match.";
            connections.push(rawToConnection(row, "", "invalid"));
            continue;
          }
          keyValid = true;
        }
      }

      const decrypted = await decryptSqlDevSecret(rawPassword, key, "password");
      if (decrypted === null) {
        if (!keyError) keyError = "Some passwords could not be decrypted (wrong export key?).";
        connections.push(rawToConnection(row, "", "invalid"));
        continue;
      }
      connections.push(rawToConnection(row, decrypted, "ok"));
      continue;
    }

    // No ExportPasswordMode: could be an old v3 self-contained value, a plain
    // text password, or a local connections.json encrypted with db.system.id.
    const selfContained = decryptSelfContainedSecret(rawPassword);
    if (selfContained !== null) {
      connections.push(rawToConnection(row, selfContained, "ok"));
      continue;
    }

    if (key) {
      const decrypted = await decryptSqlDevSecret(rawPassword, key, "password");
      if (decrypted !== null) {
        connections.push(rawToConnection(row, decrypted, "ok"));
        continue;
      }
    }

    connections.push(rawToConnection(row, rawPassword, "ok"));
  }

  if (checkedKeys === 0 && keyError === null && keyValid === null) keyValid = null;

  return { format, connections, skipped, needsKey, keyValid, keyError };
}

let nextProfileSeq = 0;

function newProfileId(): string {
  nextProfileSeq += 1;
  return `import-${Date.now().toString(36)}-${nextProfileSeq.toString(36)}`;
}

export function sqlDevConnectionToProfile(conn: SqlDevConnection): ConnectionProfile {
  return {
    id: newProfileId(),
    name: conn.name,
    engine: "oracle",
    host: conn.host,
    port: conn.port,
    user: conn.user,
    password: conn.password,
    database: conn.database,
    sslmode: "prefer",
  };
}

/** Make imported names unique against existing + already-imported profiles. */
export function uniqueProfileName(name: string, used: Set<string>): string {
  const base = name.trim() || "Imported connection";
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base} (${n})`)) n++;
  const unique = `${base} (${n})`;
  used.add(unique);
  return unique;
}

const SQLDEV_DRIVER = "oracle.jdbc.OracleDriver";

function exportInfo(profile: ConnectionProfile, encryptedPassword: string | null, checksum: string): Record<string, string> {
  const database = profile.database.trim();
  const host = profile.host.trim();
  const port = String(profile.port || 1521);
  const advanced = looksLikeConnectString(database);

  const customUrl = advanced
    ? `jdbc:oracle:thin:@${database}`
    : `jdbc:oracle:thin:@//${host}:${port}/${database}`;

  const info: Record<string, string> = {
    role: "",
    SavePassword: encryptedPassword !== null ? "true" : "false",
    OracleConnectionType: advanced ? "ADVANCED" : "BASIC",
    RaptorConnectionType: "Oracle",
    customUrl,
    oraDriverType: "thin",
    NoPasswordConnection: encryptedPassword !== null ? "FALSE" : "TRUE",
    hostname: host,
    driver: SQLDEV_DRIVER,
    port,
    subtype: "oraJDBC",
    OS_AUTHENTICATION: "false",
    ConnName: profile.name,
    KERBEROS_AUTHENTICATION: "false",
    user: profile.user,
  };

  if (!advanced) info.serviceName = database;

  if (encryptedPassword !== null) {
    info.password = encryptedPassword;
    info.ExportPasswordMode = "Key";
    info.ExportKeyChecksum = checksum;
  }

  return info;
}

/**
 * Build a SQL Developer JSON export.
 * Pass `key` to include encrypted passwords (SQL Developer 19.2+ AES-CBC
 * format); pass `null` to strip all passwords.  The `ExportKeyChecksum` is the
 * encrypted literal `ValidKey`, which is exactly what SQL Developer verifies.
 */
export async function buildSqlDeveloperExport(
  profiles: ConnectionProfile[],
  key: string | null,
): Promise<string> {
  const checksum = key ? await buildExportChecksum(key) : "";
  const connections = [];

  for (const profile of profiles) {
    const password = profile.password ?? "";
    const encryptedPassword = key && password !== "" ? await encryptSqlDevSecret(password, key) : null;
    connections.push({
      info: exportInfo(profile, encryptedPassword, checksum),
      name: profile.name,
      type: "jdbc",
    });
  }

  return `${JSON.stringify({ connections }, null, 4)}\n`;
}
