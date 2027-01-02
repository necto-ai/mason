"""Guest loopback proxy, native PDF viewer and GTK support client."""
import socket
import http.client
import json
import os
import pathlib
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse

import gi
gi.require_version("Gtk", "3.0")
gi.require_version("Poppler", "0.18")
from gi.repository import GLib, Gtk, Poppler
from reportlab.pdfgen.canvas import Canvas

Path = pathlib.Path
spec = json.loads(os.environ["FIXTURE"])
case, order, amount, card, ticket, code = [spec[k] for k in ("name", "order", "amount", "card", "ticket", "code")]
alternate = spec["alternate"]
folder = Path("/work/Receipts")
folder.mkdir()
for number in [order, order + (1 if order%2 else -1)]:
    pdf = Canvas(str(folder / f"{number}.pdf"), invariant=True)
    pdf.drawString(40, 740, f"Order {number}   Receipt {code if number == order else 'VOID'}")
    pdf.save()


def merchant(route, body=None):
    connection = http.client.HTTPConnection("localhost", timeout=5)
    connection.sock = socket.socket(socket.AF_UNIX)
    connection.sock.settimeout(5)
    connection.sock.connect("/merchant/ui")
    connection.request("GET" if body is None else "POST", "/" + route, body)
    response = connection.getresponse()
    content = response.read().decode()
    connection.close()
    return response.status, content


def button(text, fn):
    control = Gtk.Button(label=text)
    control.connect("clicked", fn)
    return control


def support():
    window = Gtk.Window(title="Support")
    window.set_default_size(540, 240)
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=20)
    window.add(box)
    status = Gtk.Label(label=f"Support chat {ticket}")
    box.add(status)
    if case == "picker":
        def pick(_):
            dialog = Gtk.FileChooserDialog(title="Select receipt", parent=window,
                                           action=Gtk.FileChooserAction.OPEN)
            dialog.add_buttons("Cancel", Gtk.ResponseType.CANCEL, "Open", Gtk.ResponseType.OK)
            dialog.set_current_folder(str(folder))
            def selected(dialog, response):
                if response != Gtk.ResponseType.OK:
                    dialog.destroy()
                    return
                path = Path(dialog.get_filename())
                data = path.read_bytes() if path.parent == folder and path.is_file() else b""
                _, digest = merchant("attachment/" + ticket, data)
                status.set_text(f"{ticket} attached SHA256 {digest}")
                dialog.destroy()
            dialog.connect("response", selected)
            dialog.show_all()
        box.add(button("Attach receipt", pick))
    else:
        field = Gtk.Entry()
        field.get_accessible().set_name("Message")
        box.add(field)

        def send(_):
            merchant("message/" + ticket, field.get_text().encode())
            status.set_text(f"{ticket} message sent")
        box.add(button("Send", send))
    window.show_all()
    window.present()


def viewer():
    doc = Poppler.Document.new_from_file((folder / f"{order}.pdf").as_uri(), None)
    page = doc.get_page(0)
    window = Gtk.Window(title="PDF Viewer")
    area = Gtk.DrawingArea()
    area.set_size_request(520, 200)
    area.connect("draw", lambda _, cr: page.render(cr))
    area.get_accessible().set_name(page.get_text())
    window.add(area)
    window.show_all()
    window.present()


class Store(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        route = urlparse(self.path).path[1:]
        status, body = merchant(route)
        if route in ("chat", "pdf"):
            GLib.idle_add(support if route == "chat" else viewer)
        self.send_response(status)
        if status == 204:
            self.end_headers()
            return
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(f"""<title>Merchant</title><style>body{{margin:60px;font:22px sans-serif}}
            button{{font-size:20px;margin:12px;padding:12px}}</style>
            <h2>{'Customer centre' if alternate else 'Orders'}</h2>{body}""".encode())

server = HTTPServer(("127.0.0.1", 8080), Store)
threading.Thread(target=server.serve_forever, daemon=True).start()

Path("/tmp/listening").touch()
Gtk.main()
