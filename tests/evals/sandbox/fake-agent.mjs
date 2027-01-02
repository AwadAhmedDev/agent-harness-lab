// Faux agent : un programme déterministe, sans modèle, identifiant ni réseau.
// Usage : node fake-agent.mjs <mode> [arguments]

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const [mode, ...args] = process.argv.slice(2);

const modes = {
  exit: ([code]) => {
    process.exitCode = Number(code);
  },
  // Montre ce que le programme a reçu, sur deux sorties distinctes.
  report: (values) => {
    process.stdout.write(JSON.stringify({ values, env: process.env }));
    process.stderr.write("Terminé");
  },
  write: ([path, content]) => writeFileSync(path, content),
  // `text` est répété `count` fois.
  flood: ([text, count]) => {
    process.stdout.write(text.repeat(Number(count)));
  },
  kill: () => process.kill(process.pid, "SIGKILL"),
  // Lance un petit-fils du harness, puis attend ("wait") ou se termine
  // ("leave"). Une minute au plus : un test interrompu ne laisse rien de durable.
  child: ([then, stdio, detached]) => {
    const pause = "setTimeout(() => {}, 60_000)";
    const child = spawn(process.execPath, ["-e", pause], {
      stdio: ["ignore", stdio, "ignore"],
      detached: detached === "detached",
      windowsHide: true,
    });
    process.stdout.write(JSON.stringify([process.pid, child.pid]));
    if (then === "wait") setTimeout(() => {}, 60_000);
    else child.unref();
  },
};

modes[mode](args);
