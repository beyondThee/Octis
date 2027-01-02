/**
 * preload.js
 * ────────────────────────────────────────────────────────────
 * The only bridge between the page and Electron. It exposes two
 * functions for the Print pack and nothing else:
 *   window.qnDesktop.savePdf(html, name)  → saves a PDF the student picks a place for
 *   window.qnDesktop.printHtml(html)      → opens the normal Windows print box
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('qnDesktop', {
  savePdf:   (html, name) => ipcRenderer.invoke('qn-save-pdf', { html, name }),
  printHtml: (html)       => ipcRenderer.invoke('qn-print', { html }),
});
