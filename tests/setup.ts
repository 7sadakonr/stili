import { afterAll } from "bun:test";
import { removeTempDirs } from "./tmp";

// bun test ไม่เรียก process.on("exit") จึงต้องลบด้วย afterAll ของ preload
afterAll(removeTempDirs);
