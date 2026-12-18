import importlib.util
import json
import os
import threading
import unittest
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location('mock_worker', os.path.join(ROOT, 'build', 'mock-worker.py'))
mock_worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mock_worker)

CODE = '0123456789abcdef0123456789abcdef'
ORIGIN = 'http://localhost:8743'


class MockWorkerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        mock_worker.STORE.clear()
        cls.httpd = mock_worker.Server(('127.0.0.1', 0), mock_worker.Handler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def _req(self, method, path='/', body=None, headers=None):
        h = {'origin': ORIGIN, 'x-sync-code': CODE}
        if headers:
            h.update(headers)
        data = json.dumps(body).encode() if body is not None else None
        if data is not None:
            h.setdefault('content-type', 'application/json')
        req = urllib.request.Request(f'http://127.0.0.1:{self.port}{path}', data=data, headers=h, method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, dict(r.headers), r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers), e.read().decode()

    def test_cors_and_conflict_flow(self):
        st, hdrs, _ = self._req('OPTIONS')
        self.assertEqual(st, 204)
        self.assertIn('x-base-updated-at', hdrs.get('access-control-allow-headers', ''))
        self.assertIn('x-cloud-updated-at', hdrs.get('access-control-expose-headers', ''))

        st, _, raw = self._req('PUT', body={'v': 1, 'slim': [{'id': 1}]})
        self.assertEqual(st, 200)
        rev1 = json.loads(raw)['updatedAt']

        st, hdrs, _ = self._req('GET')
        self.assertEqual(st, 200)
        self.assertEqual(hdrs.get('x-cloud-updated-at'), str(rev1))

        st, _, raw2 = self._req('PUT', body={'v': 1, 'slim': [{'id': 1}, {'id': 2}]}, headers={'x-base-updated-at': str(rev1)})
        self.assertEqual(st, 200)
        rev2 = json.loads(raw2)['updatedAt']
        self.assertGreater(rev2, rev1)

        st, _, cf = self._req('PUT', body={'v': 1, 'slim': [{'id': 9}]}, headers={'x-base-updated-at': str(rev1)})
        self.assertEqual(st, 409)
        self.assertEqual(json.loads(cf)['serverUpdatedAt'], rev2)

        st, _, _ = self._req('PUT', body={'v': 1, 'slim': [{'id': 9}]}, headers={'x-base-updated-at': str(rev1), 'x-force-overwrite': '1'})
        self.assertEqual(st, 200)


if __name__ == '__main__':
    unittest.main()
