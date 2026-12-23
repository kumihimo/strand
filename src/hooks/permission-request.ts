import { onPermissionRequest } from './needs-you.ts';
import { buildGateDeps, runHook } from './runtime.ts';

// Only the config is loaded: no bd call, no network, no git.
await runHook((input) => onPermissionRequest(input, buildGateDeps(process.env)), 'PermissionRequest');
