#!/usr/bin/env node
import { main } from "@open-inbox/cli";

process.exitCode = await main(process.argv.slice(2));
