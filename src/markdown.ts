import { promises as fs } from "node:fs";
import path from "node:path";
import { fail } from "./errors.js";
import { pathExists, resolveWorkspacePath } from "./storage.js";

export function heading(title: string): string {
  return `# ${title.trim()}\n`;
}

export function headingWithBody(title: string, body?: string): string {
  const normalizedBody = body?.trim();
  if (!normalizedBody) return heading(title);
  return `${heading(title)}\n${normalizedBody}\n`;
}

export async function writeNewMarkdown(filePath: string, content: string, options: { force?: boolean } = {}): Promise<void> {
  if ((await pathExists(filePath)) && !options.force) {
    fail("file_exists", `File already exists: ${filePath}`);
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

export async function parseMarkdownTitle(root: string, relativePath: string, fallback: string): Promise<string> {
  try {
    const raw = await fs.readFile(resolveWorkspacePath(root, relativePath), "utf8");
    const line = raw.split(/\r?\n/).find((candidate) => candidate.trim().startsWith("# "));
    const title = line?.replace(/^#\s+/, "").trim();
    return title || fallback;
  } catch {
    return fallback;
  }
}

export async function appendTaskNote(
  root: string,
  relativePath: string,
  body: string,
  options: { author?: string; now?: Date } = {}
): Promise<void> {
  return appendMarkdownNote(root, relativePath, body, options);
}

export async function appendMarkdownNote(
  root: string,
  relativePath: string,
  body: string,
  options: { author?: string; now?: Date; heading?: string } = {}
): Promise<void> {
  const noteBody = body.trim();
  if (!noteBody) {
    fail("empty_note", "Task note body cannot be empty.");
  }
  const timestamp = (options.now ?? new Date()).toISOString();
  const authorLine = options.author ? `\nAuthor: ${options.author}` : "";
  const noteHeading = options.heading ?? "Note";
  const note = `\n\n---\n\n### ${noteHeading} - ${timestamp}${authorLine}\n\n${noteBody}\n`;
  await fs.appendFile(resolveWorkspacePath(root, relativePath), note, "utf8");
}

export async function readOptionalFile(filePath?: string): Promise<string | undefined> {
  if (!filePath) return undefined;
  return fs.readFile(filePath, "utf8");
}
