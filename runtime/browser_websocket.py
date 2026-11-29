"""Stand-in for `websockets.connect` backed by the JavaScript WebSocket API.

Covers what CommonClient uses (awaiting connect, `open`/`closed`, `send`, `close`, async iteration over
text frames), plus `last_heard` and `abandon` for the bridge's dead-link watchdog.
"""
import asyncio
import time

import js
from pyodide.ffi import create_proxy

_CLOSED = object()
# Browsers wait minutes, which strands an attempt made while the network was still coming back.
OPEN_TIMEOUT_SECONDS = 20


class BrowserWebSocket:
    def __init__(self, uri: str):
        loop = asyncio.get_running_loop()
        self._opened = loop.create_future()
        self._messages: asyncio.Queue = asyncio.Queue()
        self.open = False
        self.closed = False
        # When anything last arrived from the server.
        self.last_heard = time.monotonic()

        self._ws = js.WebSocket.new(uri)
        self._handlers = {
            "open": create_proxy(self._on_open),
            "message": create_proxy(self._on_message),
            "error": create_proxy(self._on_error),
            "close": create_proxy(self._on_close),
        }
        for name, handler in self._handlers.items():
            self._ws.addEventListener(name, handler)

    def _on_open(self, _event):
        self.open = True
        self.last_heard = time.monotonic()
        if not self._opened.done():
            self._opened.set_result(None)

    def _on_message(self, event):
        self.last_heard = time.monotonic()
        if isinstance(event.data, str):
            self._messages.put_nowait(event.data)

    def _on_error(self, _event):
        # The browser hides error details; the close event that follows ends iteration.
        if not self._opened.done():
            self._opened.set_exception(ConnectionRefusedError("WebSocket connection failed"))

    def _on_close(self, _event):
        if not self._opened.done():
            self._opened.set_exception(ConnectionRefusedError("WebSocket closed before opening"))
        self._finish()

    def _finish(self):
        if self.closed:
            return
        self.open = False
        self.closed = True
        self._messages.put_nowait(_CLOSED)
        for name, handler in self._handlers.items():
            self._ws.removeEventListener(name, handler)
            handler.destroy()

    def abandon(self) -> None:
        """Ends a connection that has gone silent without waiting for its closing handshake, which on a
        dead link may never complete."""
        self._finish()
        try:
            self._ws.close()
        except Exception:
            pass

    async def send(self, data: str) -> None:
        if self.open:
            self._ws.send(data)

    async def close(self) -> None:
        if not self.closed:
            self._ws.close()

    def __aiter__(self):
        return self

    async def __anext__(self) -> str:
        message = await self._messages.get()
        if message is _CLOSED:
            raise StopAsyncIteration
        return message


async def connect(uri: str, **_kwargs) -> BrowserWebSocket:
    # TLS, ping and max_size are handled by the browser, so CommonClient's extra arguments are ignored.
    # CommonClient retries with wss:// after a websockets.InvalidMessage, but the browser only reports
    # a generic failure, so retry here instead.
    try:
        return await _open(uri)
    except ConnectionRefusedError:
        if not uri.startswith("ws://"):
            raise
        return await _open("wss://" + uri[len("ws://"):])


async def _open(uri: str) -> BrowserWebSocket:
    socket = BrowserWebSocket(uri)
    try:
        await asyncio.wait_for(socket._opened, OPEN_TIMEOUT_SECONDS)
    except asyncio.TimeoutError:
        socket.abandon()
        raise
    return socket


def install() -> None:
    import CommonClient
    import websockets

    websockets.connect = connect
    # server_loop builds an ssl context (certifi and the ssl module) for wss:// before calling connect.
    # The browser does TLS, so there's nothing to build.
    CommonClient.get_ssl_context = lambda: None
