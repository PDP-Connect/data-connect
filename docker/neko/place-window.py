#!/usr/bin/env python3
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
"""Place an X11 window with the window manager's own "move and resize" request.

Openbox keeps a window that a program moves with a plain XMoveWindow on the
screen, so a window cannot be moved up past the top edge that way. A pager's
`_NET_MOVERESIZE_WINDOW` request is honoured as given. start-chromium.sh uses
this to put the remote browser's tab strip above the screen, so only the
address bar and the page are streamed.

Usage: place-window.py WINDOW_ID X Y WIDTH HEIGHT   (WINDOW_ID in decimal)
"""

import ctypes
import sys

X11 = ctypes.CDLL("libX11.so.6")
X11.XOpenDisplay.restype = ctypes.c_void_p
X11.XInternAtom.restype = ctypes.c_ulong
X11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
X11.XDefaultRootWindow.restype = ctypes.c_ulong
X11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
X11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
X11.XFlush.argtypes = [ctypes.c_void_p]

CLIENT_MESSAGE = 33
SUBSTRUCTURE_REDIRECT_AND_NOTIFY_MASK = (1 << 20) | (1 << 19)
# Flags word of the request: x, y, width and height are all set; the sender is a pager (source 2).
MOVE_RESIZE_FLAGS = (1 << 8) | (1 << 9) | (1 << 10) | (1 << 11) | (2 << 12)


class ClientMessage(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int),
        ("data", ctypes.c_long * 5),
    ]


def main(argv):
    window, x, y, width, height = (int(value) for value in argv[1:6])
    display = X11.XOpenDisplay(None)
    if not display:
        return 1
    message = ClientMessage()
    message.type = CLIENT_MESSAGE
    message.send_event = 1
    message.display = display
    message.window = window
    message.message_type = X11.XInternAtom(display, b"_NET_MOVERESIZE_WINDOW", 0)
    message.format = 32
    message.data[:] = [MOVE_RESIZE_FLAGS, x, y, width, height]
    X11.XSendEvent(display, X11.XDefaultRootWindow(display), 0, SUBSTRUCTURE_REDIRECT_AND_NOTIFY_MASK, ctypes.byref(message))
    X11.XFlush(display)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
