import { resolve } from "node:path";

export function isInWorkspace(filePath: string, folders: string[]): boolean {
  const resolved = resolve(filePath);
  return folders.some((folder) => resolved.startsWith(`${folder}/`));
}
