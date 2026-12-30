// アイコンのクリックで操作ウィンドウを開く（既に開いていれば前面に出す）
chrome.action.onClicked.addListener(async (tab) => {
  const base = chrome.runtime.getURL("app.html");
  const existing = (await chrome.tabs.query({})).find((t) => t.url?.startsWith(base));
  if (existing) {
    await chrome.windows.update(existing.windowId, { focused: true });
    return;
  }
  await chrome.windows.create({
    url: `${base}?tab=${tab.id}`,
    type: "popup",
    width: 560,
    height: 720,
  });
});
