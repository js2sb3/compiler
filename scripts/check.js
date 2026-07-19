import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {spawn} from "node:child_process";

const roots = ["src", "bin", "scripts", "test"];
const files = [];

const walk = async directory => {
  let entries;
  try {
    entries = await fs.readdir(directory, {withFileTypes: true});
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(fullPath);
    else if (entry.name.endsWith(".js")) files.push(fullPath);
  }
};

for (const root of roots) await walk(root);

for (const file of files) {
  const status = await new Promise(resolve => {
    const child = spawn(process.execPath, ["--check", file], {stdio: "inherit"});
    child.on("exit", code => resolve(code ?? 1));
  });
  if (status !== 0) process.exit(status);
}

process.stdout.write(`syntax checked ${files.length} JavaScript files\n`);
