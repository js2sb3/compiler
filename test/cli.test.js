import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {promisify} from "node:util";
import test from "node:test";
import {strFromU8, unzipSync} from "fflate";

const execFileAsync = promisify(execFile);
const cliPath = path.resolve("bin/js2sb3.js");

test("js2sb3 build compiles main.js in the current workspace", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "js2sb3-build-"));
  await fs.writeFile(
    path.join(directory, "main.js"),
    `const text = "abc"; say(text[0]);\n`
  );

  const built = await execFileAsync(
    process.execPath,
    [cliPath, "build"],
    {cwd: directory}
  );
  assert.match(built.stdout, /compiled main\.js -> dist\/project\.sb3/);
  const archivePath = path.join(directory, "dist/project.sb3");
  const archive = unzipSync(await fs.readFile(archivePath));
  const project = JSON.parse(strFromU8(archive["project.json"]));
  assert.deepEqual(project.targets.find(target => target.isStage).blocks, {});
  assert.ok(Object.keys(project.targets.find(target => target.name === "main").blocks).length > 0);
});

test("js2sb3 build accepts explicit input and output options", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "js2sb3-options-"));
  await fs.writeFile(path.join(directory, "entry.js"), `say(Math.PI);\n`);

  await execFileAsync(
    process.execPath,
    [
      cliPath,
      "build",
      "entry.js",
      "-o",
      "custom.sb3",
      "--emit-ir",
      "custom.ir.json",
      "--project-json",
      "project.json"
    ],
    {cwd: directory}
  );
  await fs.access(path.join(directory, "custom.sb3"));
  await fs.access(path.join(directory, "custom.ir.json"));
  await fs.access(path.join(directory, "project.json"));
});

test("legacy direct input remains supported and new command is rejected", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "js2sb3-legacy-"));
  await fs.writeFile(path.join(directory, "entry.js"), `say("legacy");\n`);

  await execFileAsync(
    process.execPath,
    [cliPath, "entry.js"],
    {cwd: directory}
  );
  await fs.access(path.join(directory, "entry.sb3"));

  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, "new"], {cwd: directory}),
    error => /new command はありません/.test(error.stderr)
  );
});
