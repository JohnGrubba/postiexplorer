import type { ConnectionProfile, DbEngine } from "../types";

const KEY = "postiexplorer.profiles.v1";

/** Older profiles have no `engine` — treat them as PostgreSQL. */
function normalize(p: Partial<ConnectionProfile>): ConnectionProfile {
  return {
    id: p.id ?? Math.random().toString(36).slice(2),
    name: p.name ?? "Untitled",
    engine: p.engine === "oracle" ? "oracle" : "postgres",
    host: p.host ?? "localhost",
    port: p.port ?? (p.engine === "oracle" ? 1521 : 5432),
    user: p.user ?? (p.engine === "oracle" ? "system" : "postgres"),
    password: p.password ?? "",
    database: p.database ?? "",
    sslmode: p.sslmode ?? "prefer",
  };
}

export function loadProfiles(): ConnectionProfile[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<ConnectionProfile>[];
    return Array.isArray(parsed) ? parsed.map(normalize) : [];
  } catch {
    return [];
  }
}

export function saveProfiles(profiles: ConnectionProfile[]) {
  localStorage.setItem(KEY, JSON.stringify(profiles));
}

export function newProfile(engine: DbEngine = "postgres"): ConnectionProfile {
  return {
    id: Math.random().toString(36).slice(2),
    name: engine === "oracle" ? "Oracle" : "Localhost",
    engine,
    host: "localhost",
    port: engine === "oracle" ? 1521 : 5432,
    user: engine === "oracle" ? "system" : "postgres",
    password: "",
    database: "",
    sslmode: "prefer",
  };
}
