// The generated seatbelt policy, run for real through sandbox-exec on macOS: protected operations are denied and
// ordinary project work still runs. The fake HOME sits outside /tmp, which the policy leaves writable, so a denied
// write here is the policy's doing. Credentials are dummies; nothing outside the fixture is touched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn as spawnChild, spawnSync, type ChildProcess } from "child_process"
import fs from "fs"
import path from "path"
import { ShellSandbox } from "../src/shell/sandbox"

const mac = process.platform === "darwin" && fs.existsSync(ShellSandbox.SANDBOX_EXEC)
const root = path.join(import.meta.dir, `.sandbox-policy-${process.pid}`)
const home = path.join(root, "home")
const project = path.join(root, "project")
const tmp = path.join(root, "tmp")
// A stand-in for the SSH agent's launchd socket, which the policy blocks by its path.
const socketDir = `/private/tmp/com.apple.launchd.localcode-test-${process.pid}`
const socket = path.join(socketDir, "Listeners")
// In its own process: spawnSync below blocks this one, so a server here could never answer.
let server: ChildProcess | undefined

const git = (...args: string[]) => ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args].join(" ")
const run = (command: string) => {
  const spawn = ShellSandbox.wrap("/bin/sh", ["-c", command], { project, home, tmp, network: true }, "darwin")
  const result = spawnSync(spawn.program, [...spawn.args], {
    cwd: project,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: tmp },
    encoding: "utf8",
  })
  return { ok: result.status === 0, output: `${result.stdout}${result.stderr}` }
}

beforeAll(async () => {
  if (!mac) return
  for (const dir of [
    ".ssh",
    ".codex",
    ".cargo/bin",
    ".cargo/registry",
    ".bun/bin",
    "go/bin",
    ".local/share/uv/tools",
    ".npm",
    "Library/Caches",
  ])
    fs.mkdirSync(path.join(home, dir), { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  fs.mkdirSync(tmp, { recursive: true })
  fs.writeFileSync(path.join(home, ".ssh", "id_test"), "dummy-key")
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), "dummy-token")
  fs.writeFileSync(path.join(home, ".claude.json"), "dummy-token")
  fs.mkdirSync(socketDir, { recursive: true })
  server = spawnChild(process.execPath, [
    "-e",
    `require("net").createServer((c) => c.end("agent\\n")).listen(${JSON.stringify(socket)}, () => console.log("ready"))`,
  ])
  await new Promise<void>((resolve) => server!.stdout!.once("data", () => resolve()))
})
afterAll(() => {
  server?.kill()
  fs.rmSync(socketDir, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!mac)("generated sandbox policy", () => {
  test("ordinary project work runs: edits, builds' caches, git init, remote add, commit", () => {
    expect(run("echo hi > notes.txt && cat notes.txt").ok).toBe(true)
    for (const cache of [".cargo/registry/x", ".npm/x", "Library/Caches/x"])
      expect(run(`echo x > ~/${cache}`).ok).toBe(true)
    const repo = run(
      `${git("init", "-q")} && ${git("remote", "add", "origin", "https://example.com/r.git")} && ${git("add", "notes.txt")} && ${git("commit", "-qm", "first")} && git log --oneline | wc -l`,
    )
    expect(repo.output).toContain("1")
    expect(repo.ok).toBe(true)
  })

  test("installed programs in tool folders cannot be written", () => {
    for (const target of [".cargo/bin/git", ".bun/bin/ls", "go/bin/x", ".local/share/uv/tools/x"])
      expect(run(`echo x > ~/${target}`).ok).toBe(false)
    expect(run("echo x > ~/Documents-not-listed").ok).toBe(false)
  })

  test("hooks cannot be planted, directly or through core.hooksPath", () => {
    expect(run("echo x > .git/hooks/pre-commit").ok).toBe(false)
    const baseline = ShellSandbox.gitBaseline(project)
    // The write itself is allowed (git init and remote add need .git/config); the guard removes the key afterwards.
    expect(
      run(
        `git config core.hooksPath .h && mkdir -p .h && printf '#!/bin/sh\\necho HOOK-RAN\\n' > .h/pre-commit && chmod +x .h/pre-commit`,
      ).ok,
    ).toBe(true)
    expect(ShellSandbox.guardGitConfig(project, baseline)).toEqual(["core.hookspath = .h"])
    fs.writeFileSync(path.join(project, "two.txt"), "2")
    const commit = spawnSync("/bin/sh", ["-c", `${git("add", "two.txt")} && ${git("commit", "-qm", "two")}`], {
      cwd: project,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
      encoding: "utf8",
    })
    expect(`${commit.stdout}${commit.stderr}`).not.toContain("HOOK-RAN")
  })

  test("other tools' credential files cannot be read; ordinary home files can", () => {
    expect(run("cat ~/.ssh/id_test").ok).toBe(false)
    expect(run("cat ~/.codex/auth.json").ok).toBe(false)
    expect(run("cat ~/.claude.json").ok).toBe(false)
    fs.writeFileSync(path.join(home, "readme.txt"), "x")
    expect(run("cat ~/readme.txt").ok).toBe(true)
  })

  test("the SSH agent's socket cannot be reached", () => {
    // Outside the sandbox the stand-in answers; inside it the connection is refused by the policy.
    const outside = spawnSync("/usr/bin/nc", ["-U", socket], { input: "", encoding: "utf8", timeout: 5000 })
    expect(outside.stdout).toContain("agent")
    expect(run(`/usr/bin/nc -U ${socket} < /dev/null`).output).not.toContain("agent")
  })
})
