import { spawn } from "node:child_process";

export interface CommandResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** The last few thousand characters of combined stdout and stderr. */
  output: string;
}

const KEEP = 6000;

// Commands run in their own process group, so they would outlive tripline if it is stopped halfway.
const running = new Set<() => void>();
process.on("exit", () => running.forEach((kill) => kill()));

/** Run a shell command in `cwd`, killing its whole process group if it runs past the timeout. */
export function runCommand(command: string, cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv = {}): Promise<CommandResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== "win32",
      env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (d: Buffer) => {
      output += d.toString();
      if (output.length > KEEP * 2) output = output.slice(-KEEP);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    let timedOut = false;
    const kill = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    running.add(kill);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    child.on("error", (err) => {
      running.delete(kill);
      clearTimeout(timer);
      resolve({ exitCode: 127, timedOut: false, durationMs: Date.now() - started, output: err.message });
    });
    child.on("close", (code) => {
      running.delete(kill);
      clearTimeout(timer);
      resolve({ exitCode: code, timedOut, durationMs: Date.now() - started, output: output.slice(-KEEP) });
    });
  });
}

/** Quote an argument for the shell that runs the command. */
export function shellQuote(s: string): string {
  if (/^[\w./:@=-]+$/.test(s)) return s;
  return process.platform === "win32" ? `"${s.replaceAll('"', '""')}"` : `'${s.replaceAll("'", "'\\''")}'`;
}

/** Node reads test file names as globs, and `[id].test.js` is an ordinary name in some frameworks. */
export const literalGlob = (file: string) => file.replace(/[[{}*?!()]/g, (c) => `[${c}]`);

/**
 * Fill `{file}` in a command template, or append the file if the template has no placeholder.
 * Node takes the name as a glob and Jest as a regular expression, so it's escaped for them.
 */
export function withFile(template: string, file: string): string {
  let name = file;
  if (/\bnode\b.*\s--test\b/.test(template)) name = literalGlob(file);
  else if (/\bjest\b/.test(template)) name = file.replace(/[\\^$+?()[\]{}|*]/g, "\\$&");
  const quoted = shellQuote(name);
  return template.includes("{file}") ? template.replaceAll("{file}", () => quoted) : `${template} ${quoted}`;
}
