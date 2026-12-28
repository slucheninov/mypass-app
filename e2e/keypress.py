"""Send keystrokes to the isolated Xvfb desktop, including browser accelerators."""

import ctypes as c
import sys

x11 = c.CDLL("libX11.so.6")
xtest = c.CDLL("libXtst.so.6")
x11.XOpenDisplay.argtypes = [c.c_char_p]
x11.XOpenDisplay.restype = c.c_void_p
x11.XStringToKeysym.argtypes = [c.c_char_p]
x11.XStringToKeysym.restype = c.c_ulong
x11.XKeysymToKeycode.argtypes = [c.c_void_p, c.c_ulong]
x11.XKeysymToKeycode.restype = c.c_ubyte
x11.XFlush.argtypes = [c.c_void_p]
xtest.XTestFakeKeyEvent.argtypes = [c.c_void_p, c.c_uint, c.c_int, c.c_ulong]

display = x11.XOpenDisplay(None)
if not display:
    sys.exit("Cannot open the lab display")
keys = [x11.XKeysymToKeycode(display, x11.XStringToKeysym(key.encode())) for key in sys.argv[1:]]
if not keys or not all(keys):
    sys.exit("Unknown X11 key")
for key in keys:
    xtest.XTestFakeKeyEvent(display, key, True, 0)
for key in reversed(keys):
    xtest.XTestFakeKeyEvent(display, key, False, 0)
x11.XFlush(display)
