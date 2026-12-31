const { contextBridge, ipcRenderer } = require("electron");

let seq = 0;

contextBridge.exposeInMainWorld("prismDesktop", {
  platform: process.platform,
  isDesktop: true,

  login(body) {
    return ipcRenderer.invoke("prism:login", body);
  },

  logout() {
    return ipcRenderer.invoke("prism:logout");
  },

  me() {
    return ipcRenderer.invoke("prism:me");
  },

  usage() {
    return ipcRenderer.invoke("prism:usage");
  },

  budgetRequests(args) {
    return ipcRenderer.invoke("prism:budgetRequests", args);
  },

  securityExceptions(args) {
    return ipcRenderer.invoke("prism:securityExceptions", args);
  },

  refresh() {
    return ipcRenderer.invoke("prism:refresh");
  },

  selectFolder() {
    return ipcRenderer.invoke("prism:selectFolder");
  },

  readWorkspaceFile(args) {
    return ipcRenderer.invoke("prism:readWorkspaceFile", args);
  },

  githubStatus() {
    return ipcRenderer.invoke("prism:githubStatus");
  },

  githubListRepos() {
    return ipcRenderer.invoke("prism:githubListRepos");
  },

  githubProxy(apiPath) {
    return ipcRenderer.invoke("prism:githubProxy", { apiPath });
  },

  getClientConfig() {
    return ipcRenderer.invoke("prism:clientConfig");
  },

  getClientAliases() {
    return ipcRenderer.invoke("prism:clientAliases");
  },

  requestJson(args) {
    return ipcRenderer.invoke("prism:requestJson", args);
  },

  startChatStream(args, callbacks) {
    const streamId = `s_${Date.now()}_${++seq}`;
    const headersCh = `prism:stream:${streamId}:headers`;
    const chunkCh = `prism:stream:${streamId}:chunk`;
    const endCh = `prism:stream:${streamId}:end`;
    const errCh = `prism:stream:${streamId}:error`;

    const cleanup = () => {
      ipcRenderer.removeAllListeners(headersCh);
      ipcRenderer.removeAllListeners(chunkCh);
      ipcRenderer.removeAllListeners(endCh);
      ipcRenderer.removeAllListeners(errCh);
    };

    ipcRenderer.on(headersCh, (_e, info) => callbacks.onHeaders(info));
    ipcRenderer.on(chunkCh, (_e, chunk) => callbacks.onChunk(chunk));
    ipcRenderer.on(endCh, () => {
      cleanup();
      callbacks.onEnd();
    });
    ipcRenderer.on(errCh, (_e, message) => {
      cleanup();
      callbacks.onError(message);
    });

    ipcRenderer.send("prism:startStream", { streamId, ...args });

    return () => {
      cleanup();
      ipcRenderer.send("prism:cancelStream", streamId);
    };
  },
});
