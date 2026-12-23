import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { setImmediate } from "node:timers/promises";
import { guest, knownHost, startSSH } from "./guest.mjs";
import { forwardSSH } from "./server.mjs";

const online = process.argv.includes("--online");
const ssh = process.argv.includes("--ssh");
const profile = process.argv.includes("--debian")
  ? "debian"
  : ssh || process.argv.includes("--alpine")
    ? "alpine"
    : "";
const { board, network, close } = await guest(profile, online);
let listener, child, dir;
try {
  const commands = [
    ...(profile
      ? []
      : [
          "ip link set eth0 up; ip addr add 10.0.2.15/24 dev eth0",
          "ip route add default via 10.0.2.2; echo nameserver 10.0.2.3 >/etc/resolv.conf",
        ]),
    "ping -c 1 10.0.2.2",
    "wget -qO- http://vm.local/",
  ];
  if (online) {
    commands.push("wget -O /tmp/release http://deb.debian.org/debian/dists/bookworm/Release && head /tmp/release");
    if (profile === "alpine") {
      commands.push(
        "apk add --no-cache --repositories-file /dev/null -X https://dl-cdn.alpinelinux.org/alpine/v3.22/main tree && tree --version",
      );
    } else if (profile === "debian") {
      commands.push(
        "url=http://deb.debian.org/debian/pool/main/t/tree/tree_2.1.0-1_arm64.deb",
        "sum=f83d01326a0071cea2d0bdea2d465add7c50e9d68c247cbe8f22f1dc7eb0eb2f",
        "/usr/lib/apt/apt-helper download-file $url /tmp/tree.deb SHA256:$sum",
        "dpkg -i /tmp/tree.deb && tree --version",
      );
    }
  }
  if (ssh) {
    dir = mkdtempSync(join(tmpdir(), "blood-ssh-"));
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", dir + "/key", "-N", "", "-C", "test"]);
    const pub = readFileSync(dir + "/key.pub", "utf8").trim();
    commands.push(...startSSH(pub));
    listener = await forwardSSH(network, 0);
    assert.equal(listener.address().address, "127.0.0.1");
  }
  const deadline = Date.now() + 180000;
  let serial = "",
    sent = 0,
    sshResult = "";
  while (true) {
    const r = board.run(500000);
    process.stdout.write(r.output);
    serial += r.output;
    if (r.poweredOff) break;
    assert.ok(Date.now() < deadline, "Guest timed out");
    if (serial.split("blood-arm64 # ").length > sent + 1) {
      if (sent < commands.length) board.input(commands[sent++] + "\r");
      else if (ssh && !child) {
        const port = listener.address().port;
        writeFileSync(dir + "/hosts", knownHost(serial, port));
        child = spawn(
          "ssh",
          [
            "-F",
            "/dev/null",
            "-o",
            "BatchMode=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "UserKnownHostsFile=" + dir + "/hosts",
            "-i",
            dir + "/key",
            "-p",
            String(port),
            "root@127.0.0.1",
            "uname -m",
          ],
          { stdio: ["ignore", "pipe", "inherit"] },
        );
        child.stdout.on("data", (b) => {
          sshResult += b;
        });
      } else if (!ssh || child.exitCode !== null) {
        board.input("poweroff -f\r");
        sent++;
      }
    }
    await setImmediate();
  }
  assert.match(serial, /1 (?:packets? )?received/);
  assert.match(serial, /\nBlood ARM64 network ready\r?\n/);
  if (online) assert.match(serial, /Origin: Debian/);
  if (online && profile) assert.match(serial, /tree v[0-9]/);
  if (ssh) {
    assert.equal(child.exitCode, 0);
    assert.equal(sshResult.trim(), "aarch64");
  }
  console.log("Guest network checks passed", { profile, online, ssh });
} finally {
  close();
  listener?.close();
  child?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
}
