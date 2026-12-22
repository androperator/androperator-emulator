// `node --import` this to run the real CLI without this account's lease root or ADB server.
import { useUnleasedBackend } from "./leaseBackends.js";

useUnleasedBackend();
