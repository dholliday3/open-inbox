#!/usr/bin/env node
import { main } from "@dholliday3/open-inbox-cli";

process.exitCode = await main(process.argv.slice(2));
