const fs = require('fs');
const path = require('path');

function writePkg(pkgName, code) {
  const dir = path.join(__dirname, 'node_modules', ...pkgName.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkgName, version: '1.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), code);
}

writePkg('@mrnima/instagram-downloader', 'exports.instagramDownload = async () => ({ status: false, result: [] });\n');
writePkg('@mrnima/tiktok-downloader', [
  "const axios = require('axios');",
  "exports.downloadTiktok = async (url) => {",
  "  const { data } = await axios.get('https://www.tikwm.com/api/?url=' + encodeURIComponent(url));",
  "  if (!data || data.code !== 0 || !data.data) return { status: false };",
  "  const d = data.data;",
  "  return { status: true, result: { dl_link: { download_mp4_hd: d.hdplay || d.play, download_mp4_2: d.play || d.wmplay, download_mp3: d.music } } };",
  "};"
].join('\n') + '\n');
writePkg('pixaldrain-sinhalasub', 'exports.PixaldrainDL = async () => null;\n');
