// Reserve the real WeChat status/capsule area rather than drawing a fake status bar.
function headerMetrics() {
  try {
    const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
    const capsule = wx.getMenuButtonBoundingClientRect();
    const statusBarHeight = Number.isFinite(info && info.statusBarHeight) ? info.statusBarHeight : 44;
    const top = Number.isFinite(capsule && capsule.top) ? capsule.top : statusBarHeight + 4;
    const height = Number.isFinite(capsule && capsule.height) && capsule.height > 0 ? capsule.height : 32;
    const bottom = Number.isFinite(capsule && capsule.bottom) ? capsule.bottom : top + height;
    const windowWidth = Number.isFinite(info && info.windowWidth) && info.windowWidth > 0 ? info.windowWidth : 375;
    const rightReserve = Number.isFinite(capsule && capsule.left) && capsule.left > 0
      ? Math.max(96, windowWidth - capsule.left + 12)
      : 108;
    const gap = Math.max(8, top - statusBarHeight);
    return {
      top,
      height,
      totalHeight: bottom + gap,
      rightReserve,
    };
  } catch (_) {
    return {
      top: 48,
      height: 32,
      totalHeight: 88,
      rightReserve: 108,
    };
  }
}

function headerHeight() {
  return headerMetrics().totalHeight;
}

module.exports = { headerHeight, headerMetrics };
