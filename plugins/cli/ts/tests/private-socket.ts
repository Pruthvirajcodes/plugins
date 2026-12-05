import fs from "node:fs";
import type net from "node:net";
import path from "node:path";

export function listenPrivate(server: net.Server, sockPath: string): Promise<void> {
  const staging = fs.mkdtempSync(path.join(path.dirname(sockPath), ".bind-"));
  const staged = path.join(staging, "s");
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(staged, () => {
      try {
        fs.chmodSync(staged, 0o600);
        fs.renameSync(staged, sockPath);
        fs.rmdirSync(staging);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
}
