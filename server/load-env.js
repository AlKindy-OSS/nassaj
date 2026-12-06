// Load environment variables from .env before other imports execute.
// The loader lives in app-env.js (no side effect) so the workflow supervisor can
// defer it past its dormant check (B-1838).
import { loadAppEnv } from './app-env.js';

loadAppEnv();
