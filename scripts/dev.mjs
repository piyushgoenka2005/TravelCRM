import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";

const isWin = process.platform === "win32";
const venvPython = path.resolve(
  isWin ? ".venv/Scripts/python.exe" : ".venv/bin/python"
);
const pythonBin = existsSync(venvPython) ? venvPython : isWin ? "python" : "python3";

const apiProc = spawn(
  pythonBin,
  ["-m", "uvicorn", "app.main:app", "--reload", "--reload-dir", "app", "--port", "8000"],
  { stdio: "inherit" }
);

const viteBin = path.resolve(
  isWin ? "node_modules/.bin/vite.cmd" : "node_modules/.bin/vite"
);
const uiProc = spawn(viteBin, [], {
  stdio: "inherit",
  shell: isWin,
});

function shutdown(signal) {
  apiProc.kill(signal);
  uiProc.kill(signal);
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

apiProc.on("exit", (code) => {
  if (code && code !== 0) {
    console.error(`[dev] Backend API exited with code ${code}`);
  }
});

uiProc.on("exit", (code) => {
  apiProc.kill();
  process.exit(code ?? 0);
});
