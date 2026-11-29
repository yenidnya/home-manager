/** Feature and task workspaces: a git checkout or a Brazil workspace, with crew branches in every repository. */
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"

export type Kind = "git" | "brazil"
export type Workspace = { kind: Kind; root: string }
export type Merge = { conflicts: string[]; errors: string[] }

type Result = { code: number; stdout: string; stderr: string }

function run(command: string, cwd: string, args: string[]) {
  return new Promise<Result>((resolve) => {
    const options = { cwd, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" as const }
    execFile(command, args, options, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0
      resolve({ code, stdout, stderr })
    })
  })
}

async function must(command: string, cwd: string, args: string[]) {
  const result = await run(command, cwd, args)
  if (result.code) throw new Error(`${command} ${args.slice(0, 2).join(" ")} in ${cwd}: ${(result.stderr || result.stdout).trim()}`)
  return result.stdout.trim()
}

const git = (cwd: string, args: string[]) => must("git", cwd, args)

export const featureBranch = (feature: string) => `crew/${feature}/main`
export const taskBranch = (feature: string, task: string) => `crew/${feature}/${task}`

function brazilRoot(dir: string): string | undefined {
  if (existsSync(path.join(dir, "packageInfo"))) return dir
  const parent = path.dirname(dir)
  return parent === dir ? undefined : brazilRoot(parent)
}

export async function locate(dir: string): Promise<Workspace> {
  const brazil = brazilRoot(dir)
  if (brazil) return { kind: "brazil", root: brazil }
  return { kind: "git", root: await git(dir, ["rev-parse", "--show-toplevel"]) }
}

// A Brazil workspace's repositories are its packages under src/.
export function repos(workspace: Workspace) {
  if (workspace.kind === "git") return ["."]
  const src = path.join(workspace.root, "src")
  if (!existsSync(src)) return []
  return readdirSync(src)
    .filter((name) => existsSync(path.join(src, name, ".git")))
    .map((name) => path.join("src", name))
}

// Every repository of the feature workspace stays on the feature branch. A repository added later starts it at its
// HEAD. Returns the commit each new feature branch starts from.
export async function prepare(workspace: Workspace, feature: string) {
  const branch = featureBranch(feature)
  const found = repos(workspace)
  if (!found.length) throw new Error(`${workspace.root} has no git repository under src/.`)
  const bases: Record<string, string> = {}
  for (const repo of found) {
    const dir = path.join(workspace.root, repo)
    const current = await git(dir, ["branch", "--show-current"])
    if (current === branch) continue
    const exists = (await run("git", dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0
    if (exists) throw new Error(`${dir} is on ${current || "a detached HEAD"}, not ${branch}. Switch it back first.`)
    bases[repo] = await git(dir, ["rev-parse", "HEAD"])
    await git(dir, ["switch", "-c", branch])
  }
  return bases
}

function packageInfoValue(root: string, key: string) {
  const info = readFileSync(path.join(root, "packageInfo"), "utf8")
  return info.match(new RegExp(`${key}\\s*=\\s*"?([^";]+)"?\\s*;`))?.[1]?.trim()
}

// The version set and event the feature workspace builds against, so a task workspace builds against the same.
async function versionSetOf(root: string) {
  const shown = (await must("brazil", root, ["ws", "show", "--root", root])).match(/Version Set:\s+(\S+?)@(\d+)/)
  if (!shown) throw new Error(`brazil ws show names no version set for ${root}.`)
  return { versionSet: shown[1], eventId: shown[2] }
}

// Everything the crew makes for a feature sits in one folder beside its workspace, so scrapping it is one delete.
export function taskRoot(workspace: Workspace, feature: string, task: string) {
  return path.join(`${workspace.root}.crew`, `${feature}-${task.toLowerCase()}`)
}

async function createBrazil(workspace: Workspace, root: string) {
  const { versionSet, eventId } = await versionSetOf(workspace.root)
  const platform = packageInfoValue(workspace.root, "platformOverride")
  const args = ["ws", "create", "--root", root, "--versionSet", versionSet, "--eventId", eventId]
  await must("brazil", path.dirname(root), [...args, ...(platform ? ["--platform", platform] : [])])
}

// A task workspace holds a git worktree of every feature repository, on the task's branch. A Brazil one is a Brazil
// workspace of its own, on the feature's version set, so it builds without touching the feature workspace.
export async function createTask(workspace: Workspace, feature: string, task: string): Promise<Workspace> {
  const root = taskRoot(workspace, feature, task)
  if (existsSync(root)) throw new Error(`${root} exists already.`)
  mkdirSync(path.dirname(root), { recursive: true })
  const brazil = workspace.kind === "brazil"
  if (brazil) await createBrazil(workspace, root)
  const found = repos(workspace)
  for (const repo of found)
    await git(path.join(workspace.root, repo), ["worktree", "add", "-b", taskBranch(feature, task), path.join(root, repo), featureBranch(feature)])
  if (brazil) await must("brazil", root, ["ws", "use", "--root", root, "--local", ...found.flatMap((repo) => ["-p", path.basename(repo)])])
  return { kind: workspace.kind, root }
}

async function eachRepo<T>(workspace: Workspace, work: (repo: string, dir: string) => Promise<T>) {
  const results: T[] = []
  for (const repo of repos(workspace)) results.push(await work(repo, path.join(workspace.root, repo)))
  return results
}

export async function uncommitted(task: Workspace) {
  const lines = await eachRepo(task, async (repo, dir) =>
    (await git(dir, ["status", "--porcelain"])).split("\n").filter(Boolean).map((line) => `${repo}: ${line.trim()}`),
  )
  return lines.flat()
}

export async function offBranch(task: Workspace, feature: string, id: string) {
  const branch = taskBranch(feature, id)
  const found = await eachRepo(task, async (repo, dir) => ((await git(dir, ["branch", "--show-current"])) === branch ? [] : [repo]))
  return found.flat()
}

export async function commitsAhead(task: Workspace, feature: string, id: string) {
  const counts = await eachRepo(task, async (_repo, dir) =>
    Number(await git(dir, ["rev-list", "--count", `${featureBranch(feature)}..${taskBranch(feature, id)}`])),
  )
  return counts.reduce((sum, count) => sum + count, 0)
}

// The task's commits and diff in every repository it changes, for the reviewer.
export async function change(task: Workspace, feature: string, id: string) {
  const range = [featureBranch(feature), taskBranch(feature, id)]
  const parts = await eachRepo(task, async (repo, dir) => {
    const log = await git(dir, ["log", "--oneline", `${range[0]}..${range[1]}`])
    if (!log) return ""
    const diff = await git(dir, ["diff", `${range[0]}...${range[1]}`])
    return `# ${repo}\n\n${log}\n\n${diff}\n`
  })
  return parts.filter(Boolean).join("\n")
}

// True when every task branch contains its feature branch, so the task joins by fast-forward.
export async function current(task: Workspace, feature: string, id: string) {
  const ancestors = await eachRepo(task, async (_repo, dir) => {
    const check = await run("git", dir, ["merge-base", "--is-ancestor", featureBranch(feature), taskBranch(feature, id)])
    return check.code === 0
  })
  return ancestors.every(Boolean)
}

export async function fastForward(workspace: Workspace, task: Workspace, feature: string, id: string) {
  const branch = featureBranch(feature)
  for (const repo of repos(task)) {
    const dir = path.join(workspace.root, repo)
    const current = await git(dir, ["branch", "--show-current"])
    if (current !== branch) throw new Error(`${dir} is on ${current || "a detached HEAD"}, not ${branch}.`)
  }
  for (const repo of repos(task)) await git(path.join(workspace.root, repo), ["merge", "--ff-only", taskBranch(feature, id)])
}

// Merges the moved feature branch into the task branch. Conflicts stay in the task workspace for its builder.
export async function mergeFeature(task: Workspace, feature: string, id: string): Promise<Merge> {
  const merge: Merge = { conflicts: [], errors: [] }
  await eachRepo(task, async (repo, dir) => {
    const behind = await run("git", dir, ["merge-base", "--is-ancestor", featureBranch(feature), taskBranch(feature, id)])
    if (behind.code === 0) return
    const result = await run("git", dir, ["merge", "--no-edit", featureBranch(feature)])
    const unmerged = (await git(dir, ["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean)
    merge.conflicts.push(...unmerged.map((file) => path.join(repo, file)))
    if (result.code && !unmerged.length) merge.errors.push(`${repo}: ${(result.stderr || result.stdout).trim()}`)
  })
  return merge
}

// A passed task's branch is in the feature branch, so it goes; a cancelled task keeps its branch and its commits.
export async function removeTask(workspace: Workspace, task: Workspace, feature: string, id: string, passed: boolean) {
  for (const repo of repos(task)) {
    const dir = path.join(workspace.root, repo)
    await git(dir, ["worktree", "remove", "--force", path.join(task.root, repo)])
    if (passed) await git(dir, ["branch", "-d", taskBranch(feature, id)])
  }
  if (task.kind === "brazil") await must("brazil", workspace.root, ["ws", "delete", "--root", task.root, "--force"])
  rmSync(task.root, { recursive: true, force: true })
}
