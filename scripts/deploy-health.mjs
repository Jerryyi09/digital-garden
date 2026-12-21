import { spawnSync } from "node:child_process"

const host = "hp@10.0.0.85"
const options = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-p", "2222", "-i", "/Users/jerryyi/.ssh/id_rsa"]

function run(command, args, capture = false) {
  const result = spawnSync(command, args, { stdio: capture ? "pipe" : "inherit", encoding: "utf8" })
  if (result.status !== 0) throw new Error(result.stderr || `${command} exited with ${result.status}`)
  return result.stdout?.trim()
}

// Validate syntax, tests, and site build before uploading to NUC.
run("node", ["--check", "studio/health/app.js"])
run("node", ["--check", "studio/health/charts.js"])
run("node", ["--check", "studio/health/config.js"])
run("npm", ["run", "build"])

const stage = run("ssh", [...options, host, "mktemp -d /tmp/garden-health-web.XXXXXX"], true)
if (!/^\/tmp\/garden-health-web\.[a-zA-Z0-9]+$/.test(stage)) {
  throw new Error("Unexpected staging path")
}
run("scp", [
  "-r",
  "-P",
  "2222",
  "-i",
  "/Users/jerryyi/.ssh/id_rsa",
  "public/studio/health",
  "public/studio/index.html",
  "scripts/deploy-health-remote.py",
  `${host}:${stage}/`,
])
run("ssh", [...options, host, `python3 ${stage}/deploy-health-remote.py ${stage}`])
