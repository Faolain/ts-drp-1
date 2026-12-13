#!/usr/bin/env node
import { pathToFileURL } from "node:url";

import { nativeCompiler } from "./index.mjs";

await import(pathToFileURL(nativeCompiler).href);
