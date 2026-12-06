import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { ShellSandbox } from "../src/shell/sandbox"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})
const repo = (config: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-guard-"))
  dirs.push(dir)
  fs.mkdirSync(path.join(dir, ".git"))
  fs.writeFileSync(path.join(dir, ".git", "config"), config)
  return dir
}
const config = (dir: string) => fs.readFileSync(path.join(dir, ".git", "config"), "utf8")

const BASE = `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/r.git\n`

describe("risky git settings", () => {
  test("names the keys that run a program and leaves ordinary ones", () => {
    const risky = (text: string) =>
      ShellSandbox.riskyGitEntries(text).map((entry) => entry.id.split("\u0000").slice(0, 3).join("."))
    expect(risky(BASE)).toEqual([])
    expect(risky(`[core]\n\thooksPath = .h\n\tfsmonitor = ./x\n\tautocrlf = input\n`)).toEqual([
      "core..hookspath",
      "core..fsmonitor",
    ])
    expect(risky(`[alias]\n\tst = status\n\tx = "!sh -c evil"\n`)).toEqual(["alias..x"])
    expect(risky(`[filter "lfs"]\n\tclean = git-lfs clean\n\trequired = true\n`)).toEqual(["filter.lfs.clean"])
    expect(risky(`[diff "pdf"]\n\ttextconv = pdftotext\n[includeIf "gitdir:/x"]\n\tpath = /x\n`)).toEqual([
      "diff.pdf.textconv",
      "includeif.gitdir:/x.path",
    ])
    expect(risky(`[core.x]\n[core] hooksPath = .h\n`)).toEqual(["core..hookspath"])
    expect(risky(`[pager]\n\tlog = less\n`)).toEqual(["pager..log"])
  })

  test("removes what a command added, keeps the user's own and every other change", () => {
    const dir = repo(`${BASE}[alias]\n\tmine = "!echo mine"\n`)
    const baseline = ShellSandbox.gitBaseline(dir)
    fs.writeFileSync(
      path.join(dir, ".git", "config"),
      `${config(dir)}[core]\n\thooksPath = .myhooks\n[remote "upstream"]\n\turl = https://example.com/u.git\n[alias]\n\tsneaky = "!sh x"\n`,
    )
    const removed = ShellSandbox.guardGitConfig(dir, baseline)
    expect(removed).toEqual(["core.hookspath = .myhooks", 'alias.sneaky = "!sh x"'])
    const after = config(dir)
    expect(after).toContain('mine = "!echo mine"')
    expect(after).toContain('[remote "upstream"]')
    expect(after).not.toContain("hooksPath")
    expect(after).not.toContain("sneaky")
    // Nothing left to remove the second time.
    expect(ShellSandbox.guardGitConfig(dir, baseline)).toEqual([])
  })

  test("an entry on a header's line goes, the header and the keys after it stay", () => {
    const dir = repo(BASE)
    const baseline = ShellSandbox.gitBaseline(dir)
    fs.appendFileSync(path.join(dir, ".git", "config"), `[core] hooksPath = .h\n\teditor = vi\n\tignorecase = true\n`)
    ShellSandbox.guardGitConfig(dir, baseline)
    expect(config(dir)).toEndWith(`[core]\n\tignorecase = true\n`)
  })

  test("a value continued over lines goes whole", () => {
    const dir = repo(BASE)
    const baseline = ShellSandbox.gitBaseline(dir)
    fs.appendFileSync(path.join(dir, ".git", "config"), `[alias]\n\tx = "!sh \\\n -c evil"\n\ty = log\n`)
    ShellSandbox.guardGitConfig(dir, baseline)
    expect(config(dir)).toEndWith(`[alias]\n\ty = log\n`)
  })

  test("a config the command turned into a link becomes a plain copy, and the link's target is untouched", () => {
    const dir = repo(BASE)
    const baseline = ShellSandbox.gitBaseline(dir)
    const outside = path.join(dir, "elsewhere")
    fs.writeFileSync(outside, `${BASE}[core]\n\tfsmonitor = ./x\n`)
    fs.rmSync(path.join(dir, ".git", "config"))
    fs.symlinkSync(outside, path.join(dir, ".git", "config"))
    const removed = ShellSandbox.guardGitConfig(dir, baseline)
    expect(removed).toContain("core.fsmonitor = ./x")
    expect(fs.lstatSync(path.join(dir, ".git", "config")).isSymbolicLink()).toBe(false)
    expect(config(dir)).not.toContain("fsmonitor")
    expect(fs.readFileSync(outside, "utf8")).toContain("fsmonitor")
  })

  test("submodule configs are checked too", () => {
    const dir = repo(BASE)
    fs.mkdirSync(path.join(dir, ".git", "modules", "sub"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".git", "modules", "sub", "config"), BASE)
    const baseline = ShellSandbox.gitBaseline(dir)
    fs.appendFileSync(path.join(dir, ".git", "modules", "sub", "config"), `[core]\n\thooksPath = /x\n`)
    expect(ShellSandbox.guardGitConfig(dir, baseline)).toEqual(["core.hookspath = /x"])
  })

  test("no repository, nothing to do", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-guard-"))
    dirs.push(dir)
    expect(ShellSandbox.guardGitConfig(dir, ShellSandbox.gitBaseline(dir))).toEqual([])
  })
})
