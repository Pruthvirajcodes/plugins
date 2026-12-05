import fs from "node:fs";
import type net from "node:net";
import path from "node:path";

export function listenPrivate(server: net.Server, sockPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let staging: string | null = null;
    const fail = (error: unknown) => {
      try {
        if (staging !== null) fs.rmSync(staging, { recursive: true, force: true });
      } catch {}
      reject(error);
    };
    try {
      staging = fs.mkdtempSync(path.join(path.dirname(sockPath), ".bind-"));
      const staged = path.join(staging, "s");
      server.once("error", fail);
      server.listen(staged, () => {
        server.off("error", fail);
        try {
          fs.chmodSync(staged, 0o600);
          fs.renameSync(staged, sockPath);
          fs.rmdirSync(staging as string);
          resolve();
        } catch (error) {
          fail(error);
        }
      });
    } catch (error) {
      fail(error);
    }
  });
}
