import path from 'node:path';

const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
const userProfile = process.env.USERPROFILE || '';

export const TRAE_DIR = path.join(appData, 'Trae CN');
export const TRAE_STATE_DB = path.join(TRAE_DIR, 'User', 'globalStorage', 'state.vscdb');
export const TRAE_LOGS_DIR = path.join(TRAE_DIR, 'logs');
export const TRAE_TOKEN_FILE = path.join(userProfile, '.trae-cn', 'trae-jwt-token');
export const TRAE_AGENT_DIR = path.join(TRAE_DIR, 'ModularData', 'ai-agent');
