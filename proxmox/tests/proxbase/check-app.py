import json
import sys
from urllib.request import Request, urlopen

version, expected, operation = sys.argv[1:]
url = 'http://127.0.0.1:8080/'
if operation == 'write':
    request = Request(url, data=json.dumps({'value': expected}).encode(),
                      headers={'Content-Type': 'application/json'}, method='POST')
    with urlopen(request) as response:
        assert response.status == 200
with urlopen(url) as response:
    actual = json.load(response)
assert actual == {'version': version, 'value': expected}, actual
print(f'PASS: HTTP application {version} returned the expected persistent record.')
