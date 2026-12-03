// Reserve the real WeChat status/capsule area rather than drawing a fake status bar.
function headerMetrics() {
  try {
    const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
    const capsule = wx.getMenuButtonBoundingClientRect ? wx.getMenuButtonBoundingClientRect() : null;
    const statusBarHeight = Number.isFinite(info && info.statusBarHeight) && info.statusBarHeight > 0
      ? info.statusBarHeight
      : 44;
    const hasCapsule = Boolean(
      capsule
      && Number.isFinite(capsule.top) && capsule.top > 0
      && Number.isFinite(capsule.height) && capsule.height > 0
      && Number.isFinite(capsule.bottom) && capsule.bottom > capsule.top
    );
    const top = hasCapsule ? capsule.top : statusBarHeight + 4;
    const height = hasCapsule ? capsule.height : 32;
    const bottom = hasCapsule ? capsule.bottom : top + height;
    const windowWidth = Number.isFinite(info && info.windowWidth) && info.windowWidth > 0 ? info.windowWidth : 375;
    const rightReserve = hasCapsule && Number.isFinite(capsule.left) && capsule.left > 0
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
