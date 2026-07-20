#!/usr/bin/env node
import process from "node:process";
import {runCLI} from "../src/cli.js";

process.exitCode = await runCLI(process.argv.slice(2));
