#!/bin/sh
set -eu

export NPM_CONFIG_REGISTRY='https://registry.npmjs.org/'
npm install --registry='https://registry.npmjs.org/'
npm prune --omit=dev
mkdir -p dist
cp run.sh package.json package-lock.json dist/
cp server.js db.js dist/
cp -R public dist/public
cp -R node_modules dist/node_modules
chmod 755 dist/run.sh
