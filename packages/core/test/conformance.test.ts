import { storageConformance } from "../../../testing/conformance/src/index.js";
import { memoryStorage } from "../src/index.js";

storageConformance("memory", () => memoryStorage());
