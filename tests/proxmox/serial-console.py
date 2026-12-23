import socket
import sys
import time

console = socket.socket(socket.AF_UNIX)
while True:
    try:
        console.connect('/var/run/qemu-server/100.serial0')
        break
    except (FileNotFoundError, ConnectionRefusedError):
        time.sleep(0.1)
while data := console.recv(4096):
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
