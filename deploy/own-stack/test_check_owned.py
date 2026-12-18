import unittest

from check_owned import outside


def server(listen, *dial):
    proxy = {"handler": "reverse_proxy", "upstreams": [{"dial": d} for d in dial]}
    return {"listen": [listen], "routes": [{"handle": [{"handler": "subroute", "routes": [{"handle": [proxy]}]}]}]}


class CheckOwned(unittest.TestCase):
    def check(self, owned, **servers):
        return outside({"apps": {"http": {"servers": servers}}}, owned)

    def test_finds_a_provider_behind_a_local_port(self):
        found = self.check({"node2.ours.test"}, public=server(":443", "127.0.0.1:19000"),
                           hidden=server("127.0.0.1:19000", "stream.provider.test:443"),
                           peer=server(":80", "node2.ours.test:443"))
        self.assertEqual(found, {"stream.provider.test:443": {"127.0.0.1:19000"}})

    def test_passes_when_everything_is_ours(self):
        self.assertEqual(self.check(set(), public=server(":443", "127.0.0.1:8080", "[::1]:9000")), {})


if __name__ == "__main__":
    unittest.main()
