import fs from "node:fs";
import path from "node:path";

// Substitute only OS discovery output. Wpkg still checks the volume ID, marker, paths and bytes.
export function mountOptions(
  cwd: string,
  volumes: readonly { mountRoot: string; uuid: string }[],
  scanDirs = volumes.map((volume) => volume.mountRoot),
) {
  const preload = path.join(cwd, `volumes-${crypto.randomUUID()}.mjs`);
  const windows = volumes.map(({ mountRoot, uuid }) =>
    [`\\\\?\\Volume{${uuid}}\\`, `    ${mountRoot}`].join("\r\n"),
  ).join("\r\n\r\n");
  const linux = JSON.stringify({ filesystems: volumes.map(({ mountRoot, uuid }) => ({ target: mountRoot, uuid })) });
  const mac = Object.fromEntries(volumes.map(({ mountRoot, uuid }) =>
    [mountRoot, JSON.stringify({ MountPoint: mountRoot, VolumeUUID: uuid })],
  ));
  fs.writeFileSync(preload, `
    const spawn = Bun.spawnSync;
    Bun.spawnSync = (command, options) => {
      const program = command[0];
      const stdout = program === "mountvol.exe" ? ${JSON.stringify(windows)}
        : program === "findmnt" ? ${JSON.stringify(linux)}
        : program === "/usr/sbin/diskutil" ? ${JSON.stringify(mac)}[command[3]] ?? ""
        : program === "/usr/bin/plutil" ? JSON.parse(options.stdin.toString("utf8"))[command[2]] ?? ""
        : undefined;
      return stdout === undefined ? spawn(command, options) : { exitCode: stdout ? 0 : 1, stdout: Buffer.from(stdout) };
    };
  `);
  return { cwd, preload, env: { WPKG_MIRROR_SCAN_DIRS: scanDirs.join(path.delimiter) } };
}

export function createRemovableMirrorFixture(cwd: string) {
  const mountRoot = path.join(cwd, "removable-mirror");
  const uuid = crypto.randomUUID();
  fs.mkdirSync(mountRoot);
  fs.writeFileSync(path.join(mountRoot, ".wpkg-mirror.json"), JSON.stringify({ schema: "wpkg-mirror/v5", mirror_uuid: uuid }));
  return {
    mountRoot,
    mirrors: { rustfsRoot: path.join(cwd, "offline-rustfs"), removableHdds: [{ mirror_uuid: uuid }] },
    options: mountOptions(cwd, [{ mountRoot, uuid }]),
    seed({ storeDir, manifest }: { storeDir: string; manifest: { outputs: readonly { sha256: string; path: string }[] } }) {
      for (const output of manifest.outputs) {
        const hex = output.sha256.slice("sha256:".length);
        const dest = path.join(mountRoot, "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(storeDir, "out", output.path), dest);
      }
    },
  };
}
