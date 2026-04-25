import { AppError } from "./errors.js";

export function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function errorJson(error: AppError | Error): string {
  if (error instanceof AppError) {
    return json({ error: { code: error.code, message: error.message, details: error.details } });
  }
  return json({ error: { code: "unexpected_error", message: error.message } });
}

export function plain(value: unknown): string {
  if (value === null || value === undefined) return "No result\n";
  if (Array.isArray(value)) {
    if (value.length === 0) return "No results\n";
    return `${value.map((item) => plainLine(item)).join("\n")}\n`;
  }
  if (typeof value === "object") return `${plainLine(value)}\n`;
  return `${String(value)}\n`;
}

function plainLine(value: unknown): string {
  if (!value || typeof value !== "object") return String(value);
  const record = value as Record<string, unknown>;
  if ("item" in record && record.item && typeof record.item === "object") {
    const item = record.item as Record<string, unknown>;
    return `Next ${item.type} ${item.id}: ${item.title ?? ""} (${item.action})`;
  }
  if ("valid" in record && "errors" in record) {
    const errors = record.errors as unknown[];
    return record.valid ? "Valid workspace" : `Invalid workspace: ${errors.join("; ")}`;
  }
  if ("type" in record && "iteration" in record) {
    return `${record.type} iteration ${record.iteration ?? ""}`.trim();
  }
  if ("id" in record && "title" in record) {
    const pieces = [`${record.id}`, `${record.status ?? ""}`, `${record.title ?? ""}`].filter(Boolean);
    return pieces.join("  ");
  }
  return Object.entries(record)
    .map(([key, val]) => `${key}: ${typeof val === "object" ? JSON.stringify(val) : String(val)}`)
    .join("  ");
}
