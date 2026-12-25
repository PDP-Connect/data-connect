// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import { sweepServerRoutes } from "./helpers/people/server-isolation-sweep.ts";

test("person isolation of every server route, part 4 of 4", (t) => sweepServerRoutes(t, 4));
