import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Uploads arrive in a private folder on disk instead of in memory (LOAD-021). The route removes each
// file when it is stored or refused. The folder's name carries the server's process number.

const NAME = /^resqnow-uploads-(\d+)-[0-9a-f]+$/;
export const UPLOAD_FOLDER = path.join(os.tmpdir(), `resqnow-uploads-${process.pid}-${randomBytes(6).toString("hex")}`);

export const makeUploadFolder = () => fs.mkdir(UPLOAD_FOLDER, { recursive: true, mode: 0o700 });

process.once("exit", () => rmSync(UPLOAD_FOLDER, { recursive: true, force: true }));

function stillRuns(pid) {
  // After a restart a container often gives the new server the old number.
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

/** At start-up: removes the folders of servers that were killed in the middle of an upload. */
export async function removeLeftoverUploads() {
  const names = await fs.readdir(os.tmpdir()).catch(() => []);
  for (const name of names) {
    const folder = path.join(os.tmpdir(), name);
    const pid = NAME.exec(name)?.[1];
    if (!pid || folder === UPLOAD_FOLDER || stillRuns(Number(pid))) continue;
    await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
