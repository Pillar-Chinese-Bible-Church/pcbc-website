import json
import os
import subprocess
import tempfile
import unittest
from urllib.error import HTTPError
from unittest.mock import patch, call, Mock
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"google"))
import deploy as d
import website_release as config
from website_release import cloud_build, verification
import direct_retention as retirement
from io import BytesIO
from email.message import Message


class Homepages(unittest.TestCase):
    @patch("website_release.verification.HTTPSConnection")
    def test_one_sequential_public_pass_after_activation(self, connection):
        conn = connection.return_value
        page = conn.getresponse.return_value
        page.status = 200
        page.headers = Message()
        page.headers["Content-Type"] = "text/html; charset=utf-8"
        page.headers["X-PCBC-Build"] = "b"*64
        page.read.return_value = b"<html></html>"
        with patch("builtins.print") as log:
            verification.preload_homepages("b"*64)
        self.assertEqual(connection.call_args_list, [call("pillarcbc.org", timeout=5)]*3)
        self.assertEqual(conn.request.call_args_list, [
            call("GET", path, headers={"User-Agent": "PCBC-release-check/1.0"})
            for path in ("/", "/en/", "/zh-hant/")])
        self.assertEqual(conn.close.call_count, 3)
        self.assertEqual([item.args[0] for item in log.call_args_list], ["Loaded homepage"]*3)

    @patch("website_release.verification.HTTPSConnection")
    def test_timeout_redirect_or_old_build_only_warn(self, connection):
        conn = connection.return_value
        old = type("Old", (), {"status": 200, "headers": {"X-PCBC-Build": "a"*64}})
        conn.getresponse.side_effect = [TimeoutError(), type("Redirect", (), {"status": 302}), old]
        with patch("builtins.print") as log:
            verification.preload_homepages("b"*64)
        self.assertEqual(conn.request.call_count, 3)
        self.assertEqual(conn.close.call_count, 3)
        self.assertEqual(sum(item.args[0].startswith("::warning::") for item in log.call_args_list), 3)

    @patch("website_release.verification.verify_private")
    @patch("website_release.verification.proof", return_value={"revision":"version","release":"active"})
    @patch("website_release.verification.get", return_value=(
        {"code":"ready","mode":"production","siteKey":"public"},{"Access-Control-Allow-Origin":config.APEX}))
    def test_contact_mismatch_in_any_language_blocks_release(self, get, proof, private):
        def page(url, timeout):
            data = BytesIO(b'<div data-recaptcha-site-key="public">')
            data.status = 200
            data.geturl = lambda:url
            data.headers = {"X-Robots-Tag":"noindex", "X-PCBC-Release":"old" if url==stale else "active"}
            return data
        with patch.object(verification, "urlopen", side_effect=page):
            for lang in ("", "en/", "zh-hant/"):
                stale = config.GOOGLE + "/" + lang + "contact/"
                with self.assertRaisesRegex(RuntimeError,"Contact mismatch"):
                    verification.verify("version")
            stale = None
            verification.verify("version")


class CloudBuild(unittest.TestCase):
    target = "a"*40
    fingerprint = "b"*64
    build = dict(target=target, fingerprint=fingerprint, action="build")

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = patch.dict(os.environ, dict(cloud_build.EXPECTED, SOURCE_SHA=self.target, PUSH_SHA=self.target,
            PRIOR_PUSH="c"*40, RELEASE_ID="12345678-1111-2222-3333-123456789012", DOCKER_CONFIG=directory.name),
            clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.driver = Mock()
        self.driver.cloud.return_value = "temporary"
        self.driver.stage.side_effect = lambda target, fingerprint, path: path.write_text('{"staged":{}}')

    @patch("website_release.cloud_build.run")
    def test_only_an_isolated_exact_main_push_can_deploy(self, run):
        for key in [*cloud_build.EXPECTED, "PRIOR_PUSH", "PUSH_SHA", "SOURCE_SHA", "RELEASE_ID",
                    "GITHUB_ACTIONS", "RUNNER_TEMP", "CLOUDSDK_AUTH_ACCESS_TOKEN", "DOCKER_CONFIG"]:
            with self.subTest(key=key), patch.dict(os.environ, {key:"wrong"}), self.assertRaises(RuntimeError):
                cloud_build.plan()
        run.assert_not_called()
        for origin, head, status in [("fork", self.target, ""), (cloud_build.ORIGIN, "d"*40, ""),
                                     (cloud_build.ORIGIN, self.target, "!! retention/")]:
            run.side_effect = [origin, head, status]
            with self.assertRaisesRegex(RuntimeError, "checkout"):
                cloud_build.plan()
        with patch.object(Path, "exists", return_value=True), self.assertRaisesRegex(RuntimeError, "checkout"):
            cloud_build.plan()
        run.side_effect = [cloud_build.ORIGIN, self.target, "", json.dumps(self.build)]
        self.assertEqual(cloud_build.plan(), self.build)
        run.assert_called_with("node", "google/release-plan.mjs")

    @patch("website_release.cloud_build.plan")
    def test_skip_content_or_superseded_main_never_request_credentials(self, plan):
        for action in ("skip", "content"):
            plan.return_value = dict(self.build, action=action)
            cloud_build.release(self.driver)
        self.driver.guard.assert_not_called()
        plan.return_value = self.build
        self.driver.guard.side_effect = RuntimeError("newer main")
        with self.assertRaisesRegex(RuntimeError, "newer main"):
            cloud_build.release(self.driver)
        self.driver.cloud.assert_not_called()
        self.driver.stage.assert_not_called()

    @patch("website_release.cloud_build.plan", return_value=build)
    def test_stage_failure_restores_only_a_saved_checkpoint_and_still_fails(self, plan):
        def fail(target, fingerprint, path):
            self.assertEqual(os.environ["CLOUDSDK_AUTH_ACCESS_TOKEN"], "temporary")
            path.write_text('{"staged":{}}')
            raise RuntimeError("readback")
        for error in [RuntimeError("build"), fail]:
            self.driver.stage.side_effect = error
            with self.assertRaisesRegex(RuntimeError, "build|readback"):
                cloud_build.release(self.driver)
            self.assertNotIn("CLOUDSDK_AUTH_ACCESS_TOKEN", os.environ)
        self.driver.restore.assert_called_once_with({"staged":{}})
        self.driver.rerender.assert_not_called()
        self.driver.preload_homepages.assert_not_called()

    @patch("website_release.cloud_build.plan", return_value=build)
    def test_uncertain_activation_never_retries_or_restores_and_only_success_preloads(self, plan):
        self.driver.rerender.side_effect = [RuntimeError("not active"), None]
        with self.assertRaisesRegex(RuntimeError, "not active"):
            cloud_build.release(self.driver)
        self.driver.rerender.assert_called_once_with({"staged":{}}, self.target, self.fingerprint)
        self.driver.restore.assert_not_called()
        self.driver.preload_homepages.assert_not_called()
        cloud_build.release(self.driver)
        self.driver.preload_homepages.assert_called_once_with(self.fingerprint)
        self.assertNotIn("CLOUDSDK_AUTH_ACCESS_TOKEN", os.environ)


class Isolation(unittest.TestCase):
    def test_deploy_ignores_imports_from_working_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp)/"website_release.py").write_text("raise AssertionError('wrong package')")
            result = subprocess.run([sys.executable, "-I", "-B", d.__file__, "release"], cwd=tmp,
                                    env=dict(PYTHONPATH=tmp),
                                    capture_output=True, text=True, timeout=15)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("RuntimeError: Wrong origin", result.stderr)


class Registry(unittest.TestCase):
    @patch("website_release.registry.tag_request")
    def test_fixed_retention_sources_allow_creation_and_exact_reuse_only(self, request):
        digest = "sha256:" + "a"*64
        source = config.REGISTRY + "website-mirror@" + digest
        for suffix in ("retention-source", "retention-source-v2"):
            for exists in (False, True):
                for actual in (digest, "sha256:" + "b"*64):
                    with self.subTest(suffix=suffix, exists=exists, actual=actual):
                        request.reset_mock()
                        request.side_effect = [HTTPError("",409,"exists",{},None) if exists else {},
                                               {"version":"registry/versions/" + actual}]
                        if actual == digest:
                            d.tag(d.JOB, source, suffix)
                        else:
                            with self.assertRaisesRegex(RuntimeError, "tag verification"):
                                d.tag(d.JOB, source, suffix)
                        self.assertEqual([c.args[0] for c in request.call_args_list], ["POST", "GET"])
                        self.assertTrue(request.call_args.args[1].endswith("/website-mirror/tags/pcbc-" + suffix))

    @patch("website_release.registry.tag_request")
    def test_replace_existing_tag_and_verify_without_deletion(self, request):
        digest = "sha256:" + "a" * 64
        request.side_effect=[HTTPError("",409,"exists",{},None),{},{"version":"registry/versions/"+digest}]
        d.tag(config.DELIVERY,config.REGISTRY+"phase7-form@"+digest,"incoming")
        self.assertEqual([c.args[0] for c in request.call_args_list],["POST","PATCH","GET"])
        self.assertTrue(request.call_args_list[1].args[1].endswith("/phase7-form/tags/pcbc-incoming?updateMask=version"))

    @patch("website_release.registry.tag_request")
    def test_bad_tag_readback_or_wrong_package_stops(self, request):
        image = config.REGISTRY+"phase7-site@sha256:"+"b"*64
        with self.assertRaises(RuntimeError):
            d.tag(config.DELIVERY,image,"rollback")
        request.assert_not_called()
        request.side_effect=[{},{"version":"wrong"}]
        with self.assertRaises(RuntimeError):
            d.tag(d.READER,image,"live")
        self.assertTrue(request.call_args_list[0].args[1].endswith("/phase7-site/tags?tagId=pcbc-production-live"))


class Deployment(unittest.TestCase):
    def setUp(self):
        # These fixtures exercise the full-release path even after promotion.
        profile = patch.object(d, "PROFILE", "full")
        profile.start()
        self.addCleanup(profile.stop)
        for key in ("current","guard","describe","cloud","proof","verify","update","tag","run","launch"):
            stub = patch.object(d,key)
            setattr(self,key,stub.start())
            self.addCleanup(stub.stop)
        self.old = {n:dict(image="old",config="unchanged",generation=2,previous=None) for n in d.TARGETS}
        self.images = dict.fromkeys(d.TARGETS,"next")
        self.staged={n:dict(before,image="next",generation=3) for n,before in self.old.items()}
        self.record=dict(old=self.old,images=self.images,proof={"revision":"published","build":"old"},staged=self.staged)
        self.launch.return_value="website-mirror-after"
        self.proof.return_value=self.record["proof"]
        self.current.side_effect=lambda name:self.old[name]
        self.update.side_effect=lambda n,image,previous:dict(self.old[n],image=image,generation=3,
                                                            previous=previous if n==d.READER else None)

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
        # A failure after readback but before the live tag is still recoverable.
        self.tag.side_effect=[None,RuntimeError("tag unavailable")]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"record.json"
            with self.assertRaisesRegex(RuntimeError, "tag unavailable"):
                d.install(self.old, self.images, "after", "client", self.record, path)
            record = json.loads(path.read_text())
        self.assertEqual(record["staged"], {d.READER:dict(self.staged[d.READER],previous="client")})
        self.update.reset_mock()
        self.tag.side_effect=None
        self.current.side_effect={**self.old, **record["staged"]}.get
        d.restore(record)
        self.update.assert_called_once_with(d.READER,"old",None)
        self.proof.return_value={"revision":"concurrent"}
        with self.assertRaisesRegex(RuntimeError,"Active release changed"):
            d.restore(record)

    def test_unconfirmed_startup_never_authorizes_partial_rollback(self):
        self.update.side_effect = [dict(self.staged[d.READER],previous="client"), RuntimeError("startup failed")]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"record.json"
            with self.assertRaisesRegex(RuntimeError, "startup failed"):
                d.install(self.old, self.images, "after", "client", self.record, path)
            record = json.loads(path.read_text())
        self.assertEqual(record["updating"], config.DELIVERY)
        self.assertEqual(list(record["staged"]), [d.READER])
        self.update.reset_mock()
        self.tag.reset_mock()
        self.current.side_effect={**self.old, **record["staged"]}.get
        with self.assertRaisesRegex(RuntimeError, "Unconfirmed"):
            d.restore(record)
        self.update.assert_not_called()
        self.tag.assert_not_called()

    def test_restore_preflights_every_generation_and_reader_setting_in_each_profile(self):
        record = dict(self.record, frozen=True)
        for profile in ("full", "reader", "data"):
            with patch.object(d, "PROFILE", profile), patch.object(d, "publication_state",
                    return_value=(record["proof"], "1", False, True)):
                for drift in ({"generation": 4}, {"previous": "newer-client"}):
                    with self.subTest(profile=profile, drift=drift):
                        self.current.side_effect = {**self.staged, d.READER:dict(self.staged[d.READER],**drift)}.get
                        with self.assertRaisesRegex(RuntimeError, "generation changed"):
                            d.restore(record)
        self.update.assert_not_called()
        self.tag.assert_not_called()

    def test_restore_refuses_change_after_group_preflight(self):
        self.current.side_effect = [*self.staged.values(),dict(self.staged[d.JOB],generation=4)]
        with self.assertRaisesRegex(RuntimeError,"generation changed"):
            d.restore(self.record)
        self.update.assert_not_called()
        self.tag.assert_not_called()

    def test_failed_stage_verification_preserves_every_readback_for_the_restore_step(self):
        proof = self.record["proof"]
        self.verify.side_effect = [None, RuntimeError("contact verification failed")]
        with tempfile.TemporaryDirectory() as tmp, patch.object(d, "build_all", return_value=self.images), \
                patch.object(d, "client_hash", return_value="client"), patch.object(d, "PROFILE", "data"), \
                patch.object(d, "publication_state", return_value=(proof,"1",False,True)):
            path = Path(tmp)/"website-release.json"
            with self.assertRaisesRegex(RuntimeError,"contact"):
                d.stage("a"*40, "b"*64, path)
            record = json.loads(path.read_text())
            self.assertEqual(record["staged"], {**self.staged,d.READER:dict(self.staged[d.READER],previous="client")})
            self.update.reset_mock()
            self.tag.reset_mock()
            self.current.side_effect = {**record["staged"],d.READER:dict(record["staged"][d.READER],generation=5)}.get
            with self.assertRaisesRegex(RuntimeError,"generation"):
                d.restore(record)
            self.update.assert_not_called()
            self.tag.assert_not_called()
            self.launch.assert_not_called()

    def test_changed_editorial_revision_prevents_rebuild(self):
        self.proof.return_value={"revision":"other"}
        with self.assertRaisesRegex(RuntimeError,"Publication changed"):
            d.rerender(self.record,"main","build")
        self.cloud.assert_not_called()

    def test_changed_runtime_prevents_rebuild(self):
        with self.assertRaisesRegex(RuntimeError,"Runtime changed"):
            d.rerender(self.record,"main","build")
        self.cloud.assert_not_called()

    def setup_rebuild(self,status="EXECUTION_SUCCEEDED"):
        self.current.side_effect=lambda n:self.staged[n]
        self.prior={"name":"website-mirror-before","completionTimestamp":"time","completionStatus":"EXECUTION_SUCCEEDED"}
        self.final={"name":"website-mirror-after","completionTimestamp":"time","completionStatus":status}
        self.describe.side_effect=[{"status":{"latestCreatedExecution":item}} for item in [self.prior,self.final,self.final]]

    def test_verified_job_uses_editorial_proof_not_the_main_commit(self):
        self.setup_rebuild()
        d.rerender(self.record,"main","build")
        self.launch.assert_called_once_with()
        self.verify.assert_called_once_with("published","build")
        self.guard.assert_called_once_with("main")
        self.update.assert_not_called()

    def test_failed_exact_rebuild_restores_prior_images_and_verifies_baseline(self):
        self.setup_rebuild("EXECUTION_FAILED")
        with self.assertRaisesRegex(RuntimeError,"Rebuild failed"):
            d.rerender(self.record,"main","build")
        self.verify.assert_called_once_with("published","old")
        self.assertEqual(self.update.call_args_list,[call(n,"old",None) for n in reversed(d.TARGETS)])
        self.launch.assert_called_once_with()

    def test_no_restore_on_failure_after_activation_or_an_editorial_change(self):
        self.setup_rebuild("EXECUTION_FAILED")
        self.proof.side_effect=[self.record["proof"],{"build":"build","revision":"published"}]
        with self.assertRaisesRegex(RuntimeError,"hold rollback"):
            d.rerender(self.record,"main","build")
        self.update.assert_not_called()

    def test_success_followed_by_unconfirmed_verification_never_restores(self):
        self.setup_rebuild()
        self.verify.side_effect=RuntimeError("reader not ready")
        with patch("deploy.time.sleep"),self.assertRaisesRegex(RuntimeError,"reader not ready"):
            d.rerender(self.record,"main","build")
        self.update.assert_not_called()

    def test_unknown_submission_does_not_replay_or_restore(self):
        self.setup_rebuild()
        self.launch.side_effect=TimeoutError("outcome unknown")
        with self.assertRaises(TimeoutError):
            d.rerender(self.record,"main","build")
        self.update.assert_not_called()
        self.launch.assert_called_once_with()

    def test_rejected_launch_recovers_if_no_execution_has_started(self):
        self.setup_rebuild()
        self.describe.side_effect=None
        self.describe.return_value={"status":{"latestCreatedExecution":self.prior}}
        self.launch.side_effect=d.RejectedLaunch()
        with self.assertRaises(d.RejectedLaunch):
            d.rerender(self.record,"main","build")
        self.verify.assert_called_once_with("published","old")

    def test_generation_drift_blocks_recovery_before_any_changes(self):
        self.setup_rebuild("EXECUTION_CANCELLED")
        changed=dict(self.staged[d.JOB],generation=4)
        job = iter([self.staged[d.JOB], changed])
        self.current.side_effect=lambda name:next(job) if name==d.JOB else self.staged[name]
        with self.assertRaisesRegex(RuntimeError,"Runtime changed"):
            d.rerender(self.record,"main","build")
        self.update.assert_not_called()

    def test_pending_execution_after_preflight_prevents_launch_or_rollback(self):
        self.setup_rebuild()
        self.prior.pop("completionTimestamp")
        with self.assertRaisesRegex(RuntimeError,"Prior execution"):
            d.rerender(self.record,"main","build")
        self.launch.assert_not_called()
        self.update.assert_not_called()

    def test_main_advanced_before_launch_recovers_only_with_stable_baseline(self):
        self.setup_rebuild()
        self.describe.side_effect=None
        self.describe.return_value={"status":{"latestCreatedExecution":self.prior}}
        self.guard.side_effect=RuntimeError("main moved")
        with self.assertRaisesRegex(RuntimeError,"main moved"):
            d.rerender(self.record,"main","build")
        self.verify.assert_called_once_with("published","old")
        self.launch.assert_not_called()

    def test_a_different_successful_execution_cannot_stand_in_for_ours(self):
        self.setup_rebuild()
        self.describe.side_effect=None
        self.describe.return_value={"status":{"latestCreatedExecution":self.prior}}
        with patch("deploy.time.sleep"),self.assertRaisesRegex(RuntimeError,"Exact execution"):
            d.rerender(self.record,"main","build")
        self.update.assert_not_called()
        self.verify.assert_not_called()

    def test_a_new_job_after_failed_rebuild_prevents_restore(self):
        self.setup_rebuild("EXECUTION_FAILED")
        self.describe.side_effect=[{"status":{"latestCreatedExecution":item}} for item in
                                   [self.prior,self.final,dict(self.final,name="website-mirror-later")]]
        with self.assertRaisesRegex(RuntimeError,"Execution changed"):
            d.rerender(self.record,"main","build")
        self.update.assert_not_called()

class Direct(unittest.TestCase):
    @patch("deploy.cloud")
    @patch("deploy.current")
    def test_staged_reader_passes_exact_previous_script_hash(self,current,cloud):
        image=config.REGISTRY+"phase7-site@sha256:"+"e"*64
        current.return_value={"image":image}
        previous="a"*64
        d.update(d.READER,image,previous)
        self.assertIn("--update-env-vars=PREVIOUS_CONTACT_SHA="+previous,cloud.call_args.args)
        d.update(d.READER,image,None)
        self.assertIn("--remove-env-vars=PREVIOUS_CONTACT_SHA",cloud.call_args.args)

    @patch("deploy.cloud")
    @patch("deploy.describe")
    def test_expiry_updates_preserve_cleanup_contract(self,describe,cloud):
        name="pcbc-website-expiry"
        def metadata(digest,extra):
            env=dict(CONTACT_MODE="production",WEBSITE_ORIGIN=config.APEX,PUBLISHER_MODE="expire",MIRROR_BUILD=digest,**extra)
            spec={"serviceAccountName":"run-publisher@pcbc-production.iam.gserviceaccount.com",
                  "containers":[{"image":config.REGISTRY+"website-mirror@"+digest,
                                 "env":[dict(name=k,value=v) for k,v in env.items()]}]}
            return {"metadata":{"generation":"2"},"spec":{"template":{"spec":spec}},
                    "status":{"conditions":[dict(type="Ready",status="True")],"latestReadyRevisionName":"r",
                              "latestCreatedRevisionName":"r","traffic":[dict(revisionName="r",percent=100)]}}
        old,new="sha256:"+"a"*64,"sha256:"+"b"*64
        configs=set()
        for extra in ({},{"RELEASE_CLEANUP":"active","RELEASE_PINS":"opaque"}):
            before=d.state(name,metadata(old,extra))
            describe.return_value=metadata(new,extra)
            image=config.REGISTRY+"website-mirror@"+new
            after=d.update(name,image,None)
            cloud.assert_called_once_with("run","services","update",name,"--region=us-west1",
                                          "--image="+image,"--update-env-vars=MIRROR_BUILD="+new)
            cloud.reset_mock()
            self.assertEqual(before["config"],after["config"])
            configs.add(after["config"])
        self.assertEqual(len(configs),2)

    @patch.dict(d.os.environ,{"CLOUDSDK_AUTH_ACCESS_TOKEN":"offline-test"})
    @patch("deploy.HTTPSConnection")
    def test_launch_returns_exact_execution_no_overrides_or_redirects(self,connect):
        conn=connect.return_value
        response=conn.getresponse.return_value
        response.status=200
        response.read.return_value=b'{"metadata":{"name":"website-mirror-run1"}}'
        self.assertEqual(d.launch(),"website-mirror-run1")
        connect.assert_called_once_with("us-west1-run.googleapis.com",timeout=45)
        self.assertEqual(conn.request.call_args.args,("POST","/apis/run.googleapis.com/v1/namespaces/pcbc-production/jobs/website-mirror:run"))
        self.assertEqual(conn.request.call_args.kwargs["body"],b"{}")
        response.read.return_value=b'{"metadata":{"name":"foreign"}}'
        with self.assertRaisesRegex(RuntimeError,"Unknown execution"):
            d.launch()
        for code in [307,408,429,500]:
            response.status=code
            with self.assertRaisesRegex(RuntimeError,"uncertain"):
                d.launch()
        response.status=403
        with self.assertRaises(d.RejectedLaunch):
            d.launch()
        self.assertEqual(conn.close.call_count,7)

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
            self.assertEqual(package,"website-mirror")
            self.assertEqual((stage,module),("direct-v2","publisher-v2.mjs") if config.PROFILE=="data"
                             else ("direct","direct.mjs"))
            digest="sha256:"+"a"*64
            def fixture(actual):
                env=dict(CONTACT_MODE="production",WEBSITE_ORIGIN=config.APEX,PUBLISHER_MODE=actual,MIRROR_BUILD=digest)
                spec={"serviceAccountName":identity+"@"+d.PROJECT+".iam.gserviceaccount.com",
                      "containers":[dict(image=config.REGISTRY+package+"@"+digest,env=[dict(name=k,value=v) for k,v in env.items()])]}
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

    @patch("website_release.verification.HTTPSConnection")
    def test_private_probes_require_denial_and_never_follow_redirects(self, connect):
        conn=connect.return_value
        conn.getresponse.return_value.status=403
        verification.verify_private()
        self.assertEqual(connect.call_count,3)
        self.assertEqual(conn.request.call_args_list,3*[call("GET","/v1/active")])
        for status in (200,302,404,503):
            conn.getresponse.return_value.status=status
            with self.assertRaisesRegex(RuntimeError,"Private invoker check"):
                verification.verify_private()
        self.assertEqual(conn.close.call_count,7)

    def test_cleanup_witness_requires_active_google_headers(self):
        def response():
            r=BytesIO(d.json.dumps(dict(version=1,branch="live",revision="a"*40)).encode())
            r.geturl=lambda:retirement.PUBLIC
            r.status=200
            r.headers={"Cache-Control":"no-store","X-PCBC-Release":"f"*64,"X-PCBC-Build":"c"*64}
            return r
        self.assertEqual(retirement.witness(response()),{"sourceSha":"a"*40,"releaseId":"f"*64,"websiteBuild":"c"*64})
        for header in response().headers:
            item=response()
            del item.headers[header]
            with self.assertRaises(ValueError):
                retirement.witness(item)

if __name__=="__main__":
    unittest.main()
