import { outboxStorageConformance } from "../../../testing/conformance/src/index.js";
import { memoryOutboxStorage } from "../src/index.js";

outboxStorageConformance("memory", () => memoryOutboxStorage());
