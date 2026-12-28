import unittest
from unittest.mock import patch, call
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"google"))
import deploy as d

class Registry(unittest.TestCase):
    @patch("deploy.tag_request")
    def test_replace_existing_tag_and_verify_without_deletion(self, request):
        digest = "sha256:" + "a" * 64
        request.side_effect=[d.HTTPError("",409,"exists",{},None),{},{"version":"registry/versions/"+digest}]
        d.tag(d.DELIVERY,d.REGISTRY+"phase7-form@"+digest,"incoming")
        self.assertEqual([c.args[0] for c in request.call_args_list],["POST","PATCH","GET"])
        self.assertTrue(request.call_args_list[1].args[1].endswith("/phase7-form/tags/pcbc-incoming?updateMask=version"))

    @patch("deploy.tag_request")
    def test_bad_tag_readback_or_wrong_package_stops(self, request):
        image = d.REGISTRY+"phase7-site@sha256:"+"b"*64
        with self.assertRaises(RuntimeError):
            d.tag(d.DELIVERY,image,"rollback")
        request.assert_not_called()
        request.side_effect=[{},{"version":"wrong"}]
        with self.assertRaises(RuntimeError):
            d.tag(d.READER,image,"live")
        self.assertTrue(request.call_args_list[0].args[1].endswith("/phase7-site/tags?tagId=pcbc-production-live"))


class Deployment(unittest.TestCase):
    def setUp(self):
        for key in ("current","guard","describe","cloud","marker","verify","update","tag","run"):
            stub = patch.object(d,key)
            setattr(self,key,stub.start())
            self.addCleanup(stub.stop)
        self.old = {n:dict(image="old",config="unchanged",generation=2,previous=None) for n in d.TARGETS}
        self.images = dict.fromkeys(d.TARGETS,"next")
        self.run.return_value="release refs/heads/live"
        self.current.side_effect=lambda name:self.old[name]
        self.update.return_value=dict(image="next",config="unchanged")

    def test_previous_images_protected_and_no_execution_when_staging(self):
        d.install(self.old,self.images,"before","after","client")
        self.assertEqual([c.args[0] for c in self.update.call_args_list],list(d.TARGETS))
        for n in d.TARGETS:
            self.tag.assert_any_call(n,"old","rollback")
            self.tag.assert_any_call(n,"next","live")
        self.cloud.assert_not_called()

    def test_unexpected_generation_blocks_changes(self):
        self.current.side_effect=lambda n:dict(self.old[n],generation=3)
        with self.assertRaisesRegex(RuntimeError,"Concurrent"):
            d.install(self.old,self.images,"before","after","client")
        self.update.assert_not_called()

    def test_partial_restore_precondition(self):
        self.run.return_value="before refs/heads/live"
        self.current.side_effect=lambda n:dict(self.old[n],image="next" if n==d.READER else "old")
        record=dict(old=self.old,images=self.images)
        d.restore(record,"before")
        self.update.assert_called_once_with(d.READER,"old",None)
        self.run.return_value="after refs/heads/live"
        with self.assertRaisesRegex(RuntimeError,"Live moved"):
            d.restore(record,"before")

    @patch("deploy.time.sleep")
    def test_stale_pages_no_copy(self,_):
        self.marker.side_effect=RuntimeError("stale")
        with self.assertRaisesRegex(RuntimeError,"stale"):
            d.copy_once("release","build")
        self.cloud.assert_not_called()

    def test_never_copy_a_superseded_live_revision(self):
        with self.assertRaisesRegex(RuntimeError,"Live moved"):
            d.copy_once("obsolete","build")
        self.cloud.assert_not_called()

    def test_only_one_copy_and_no_mail(self):
        self.describe.side_effect=[{"status":{"latestCreatedExecution":{"name":name,"completionTimestamp":"time",
            "completionStatus":"EXECUTION_SUCCEEDED"}}} for name in ["before","after"]]
        d.copy_once("release","build")
        self.cloud.assert_called_once_with("run","jobs","execute","website-mirror","--region=us-west1","--async")
        self.verify.assert_called_once_with("release","build")
        self.marker.assert_has_calls([call(d.PAGES,"release"),call(d.APEX,"release"),call(d.PAGES,"release")])

if __name__=="__main__":
    unittest.main()
