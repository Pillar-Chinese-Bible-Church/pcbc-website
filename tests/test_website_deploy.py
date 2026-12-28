import unittest
from unittest.mock import patch, call
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"google"))
import deploy as d
import direct_retention as retirement
from io import BytesIO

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
        for key in ("current","guard","describe","cloud","marker","proof","verify","update","tag","run"):
            stub = patch.object(d,key)
            setattr(self,key,stub.start())
            self.addCleanup(stub.stop)
        self.old = {n:dict(image="old",config="unchanged",generation=2,previous=None) for n in d.TARGETS}
        self.images = dict.fromkeys(d.TARGETS,"next")
        self.record=dict(old=self.old,images=self.images,proof={"revision":"published","build":"old"})
        self.proof.return_value=self.record["proof"]
        self.current.side_effect=lambda name:self.old[name]
        self.update.return_value=dict(image="next",config="unchanged")

    def test_previous_images_protected_and_no_execution_when_staging(self):
        d.install(self.old,self.images,"after","client")
        self.assertEqual([c.args[0] for c in self.update.call_args_list],list(d.TARGETS))
        for n in d.TARGETS:
            self.tag.assert_any_call(n,"old","rollback")
            self.tag.assert_any_call(n,"next","live")
        self.cloud.assert_not_called()

    def test_unexpected_generation_blocks_changes(self):
        self.current.side_effect=lambda n:dict(self.old[n],generation=3)
        with self.assertRaisesRegex(RuntimeError,"Concurrent"):
            d.install(self.old,self.images,"after","client")
        self.update.assert_not_called()

    def test_partial_restore_precondition(self):
        self.current.side_effect=lambda n:dict(self.old[n],image="next" if n==d.READER else "old")
        d.restore(self.record)
        self.update.assert_called_once_with(d.READER,"old",None)
        self.proof.return_value={"revision":"concurrent"}
        with self.assertRaisesRegex(RuntimeError,"Active release changed"):
            d.restore(self.record)

    def test_changed_editorial_revision_prevents_rebuild(self):
        self.proof.return_value={"revision":"other"}
        with self.assertRaisesRegex(RuntimeError,"Publication changed"):
            d.rerender(self.record,"main","build")
        self.cloud.assert_not_called()

    def test_changed_runtime_prevents_rebuild(self):
        with self.assertRaisesRegex(RuntimeError,"Runtime changed"):
            d.rerender(self.record,"main","build")
        self.cloud.assert_not_called()

    def test_verified_job_uses_editorial_proof_not_the_main_commit(self):
        self.current.side_effect=lambda n:dict(self.old[n],image="next")
        self.describe.side_effect=[{"status":{"latestCreatedExecution":{"name":name,"completionTimestamp":"time",
            "completionStatus":"EXECUTION_SUCCEEDED"}}} for name in ["before","after"]]
        d.rerender(self.record,"main","build")
        self.cloud.assert_called_once_with("run","jobs","execute","website-mirror","--region=us-west1","--async")
        self.verify.assert_called_once_with("published","build")
        self.guard.assert_has_calls([call("main"),call("main")])

class Direct(unittest.TestCase):
    @patch("deploy.run")
    def test_only_current_main(self,git):
        git.return_value="revision refs/heads/main"
        d.guard("revision")
        git.assert_called_once_with("git","ls-remote","origin","refs/heads/main")
        with self.assertRaises(RuntimeError):
            d.guard("older")

    def test_resource_mode_and_digest_are_pinned(self):
        for name,mode in d.PRIVATE.items():
            package,stage,identity,module=d.TARGETS[name]
            self.assertEqual((package,stage,module),("website-mirror","direct","direct.mjs"))
            digest="sha256:"+"a"*64
            def fixture(actual):
                env=dict(CONTACT_MODE="production",WEBSITE_ORIGIN=d.APEX,PUBLISHER_MODE=actual,MIRROR_BUILD=digest)
                spec={"serviceAccountName":identity+"@"+d.PROJECT+".iam.gserviceaccount.com",
                      "containers":[dict(image=d.REGISTRY+package+"@"+digest,env=[dict(name=k,value=v) for k,v in env.items()])]}
                return {"metadata":{"generation":"2"},"spec":{"template":{"spec":{"template":{"spec":spec}} if name==d.JOB else spec}},
                        "status":{"conditions":[dict(type="Ready",status="True")],"latestReadyRevisionName":"a",
                            "latestCreatedRevisionName":"a","traffic":[dict(revisionName="a",percent=100)]}}
            self.assertTrue(d.state(name,fixture(mode))["image"].endswith(digest))
            with self.assertRaisesRegex(RuntimeError,"Unexpected publisher mode"):
                d.state(name,fixture("wrong"))

            if name != d.JOB:
                for key in ("annotation","v2"):
                    disabled=fixture(mode)
                    if key=="annotation":
                        disabled["metadata"]["annotations"]={"run.googleapis.com/invoker-iam-disabled":"true"}
                    else:
                        disabled["invokerIamDisabled"]=True
                    with self.assertRaisesRegex(RuntimeError,"Private invoker IAM disabled"):
                        d.state(name,disabled)

    @patch("deploy.HTTPSConnection")
    def test_private_probes_require_denial_and_never_follow_redirects(self, connect):
        conn=connect.return_value
        conn.getresponse.return_value.status=403
        d.verify_private()
        self.assertEqual(connect.call_count,3)
        self.assertEqual(conn.request.call_args_list,3*[call("GET","/v1/active")])
        for status in (200,302,404,503):
            conn.getresponse.return_value.status=status
            with self.assertRaisesRegex(RuntimeError,"Private invoker check"):
                d.verify_private()
        self.assertEqual(conn.close.call_count,7)

    def test_cleanup_witness_requires_active_google_headers(self):
        def response():
            r=BytesIO(d.json.dumps(dict(version=1,branch="live",revision="a"*40)).encode())
            r.geturl=lambda:retirement.PUBLIC
            r.status=200
            r.headers={"Cache-Control":"no-store","X-PCBC-Release":"f"*64,"X-PCBC-Build":"c"*64}
            return r
        self.assertEqual(retirement.witness(response()),{"sourceSha":"a"*40,"releaseId":"f"*64})
        for header in response().headers:
            item=response()
            del item.headers[header]
            with self.assertRaises(ValueError):
                retirement.witness(item)

if __name__=="__main__":
    unittest.main()
