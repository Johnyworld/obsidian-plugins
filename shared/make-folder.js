// path 파일이 들어갈 폴더를 만듦
async function makeFolder(app, path) {
  const parts = path.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    if (!(await app.vault.adapter.exists(dir))) await app.vault.createFolder(dir);
  }
}
