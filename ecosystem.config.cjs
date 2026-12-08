module.exports = {
  apps: [
    {
      name: 'trae-pm-admin',
      script: 'server.mjs',
      cwd: __dirname,
      interpreter: 'node',
      env: {
        NODE_ENV: 'production',
        PORT: 8791,
        NODE_NO_WARNINGS: '1',
        LOOKBACK_DAYS: '90'
      },
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 20,
      restart_delay: 3000,
      max_memory_restart: '600M',
      out_file: './data/logs/out.log',
      error_file: './data/logs/error.log',
      merge_logs: true,
      time: true
    }
  ]
};
