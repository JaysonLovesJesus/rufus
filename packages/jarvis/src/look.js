ObjC.import('AppKit');
ObjC.import('CoreGraphics');
function run() {
  const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  const id = ObjC.unwrap(front.bundleIdentifier);
  const now = { at: new Date().toISOString(), app: ObjC.unwrap(front.localizedName), title: '', url: '' };
  try {
    if (id === 'dev.serafim.fast' || id === 'com.ardia.browser') {
      const tab = Application(id).windows[0].activeTab();
      now.title = tab.title();
      now.url = tab.url();
    } else {
      const p = Application('System Events').processes.whose({ unixId: front.processIdentifier })[0];
      now.title = p.windows[0].name() || '';
    }
  } catch (e) {} // some apps don't have a window or a title
  // Nobody can see the screen if it's locked or off.
  const session = ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary())) || {};
  now.away = !!session.CGSSessionScreenIsLocked || !session.kCGSSessionOnConsoleKey || !!$.CGDisplayIsAsleep($.CGMainDisplayID())
    || id === 'com.apple.loginwindow' || id === 'com.apple.ScreenSaver.Engine';
  return JSON.stringify(now);
}
