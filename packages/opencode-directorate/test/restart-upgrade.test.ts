import { test } from "bun:test";

import { releasePin } from "./release-pin.ts";

const { title, verify } = releasePin.compatibility.hotOverlap;

test(title, { timeout: 60_000 }, verify);
