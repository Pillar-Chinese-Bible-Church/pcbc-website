"""No Docker or cloud calls. Run with python3 -I -B tests/publisher-v2/deployment.py."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "google"))
import deploy as d
import website_release as cfg
from website_release import verification as verify, registry, package_inputs as inputs

BASE = dict(revision="a"*40, release="b"*64, build="c"*64)
FULL = dict(BASE, release="d"*64)


class Targets(unittest.TestCase):
    def test_checkout_inventory_is_the_exact_reviewed_target(self):
        target = cfg.run("git", "rev-parse", "HEAD")
        fingerprint = cfg.run("node", "google/check-source.mjs", "--print")
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "inventory.json"
            inputs.reader_inventory(target, fingerprint, path)
            self.assertIn("Dockerfile.google", json.loads(path.read_text()))
            with self.assertRaises(FileExistsError):
                inputs.reader_inventory(target, fingerprint, path)
            with self.assertRaisesRegex(RuntimeError, "inventory differs"):
                inputs.reader_inventory(target, "0"*64, path)

    def test_profiles_separate_reader_and_writer(self):
        for profile, reader, private in [
            ("full", "canonical-active", "direct"), ("reader", "canonical-rendered", "direct"),
            ("data", "canonical-rendered", "direct-v2"),
        ]:
            targets = cfg.release_targets(profile)
            self.assertEqual(list(targets), list(cfg.TARGETS))
            self.assertEqual(targets[d.READER][1], reader)
            for name in d.PRIVATE:
                self.assertEqual(targets[name][1], private)
                self.assertEqual(targets[name][2], cfg.TARGETS[name][2])
            cmd = inputs.docker_build(reader, "offline", BASE["build"])
            self.assertEqual("WEBSITE_BUILD="+BASE["build"] in cmd, profile != "full")
        with self.assertRaises(RuntimeError):
            cfg.release_targets("shadow-reader")

    def test_only_independent_packages_overlap(self):
        barrier = threading.Barrier(2, timeout=5)
        def build(name, fingerprint, target):
            if name in (cfg.READER, cfg.DELIVERY):
                barrier.wait()
            self.assertEqual((fingerprint, target), ("fingerprint", "target"))
            return "image-" + name
        with patch.object(registry, "build_image", side_effect=build) as worker, patch.object(registry, "tag") as tag:
            images = registry.build_packages("fingerprint", "target")
        self.assertEqual(worker.call_count, 3)
        self.assertEqual(tag.call_count, 3)
        self.assertEqual(list(images), list(cfg.TARGETS))
        self.assertEqual(len(set(images.values())), 3)
        self.assertEqual(len({images[n] for n in cfg.PRIVATE}), 1)
        for name, image in images.items():
            if name in (cfg.READER, cfg.DELIVERY):
                self.assertEqual(image, "image-" + name)
                tag.assert_any_call(name, image, "incoming")

    def test_failed_package_prevents_incoming_promotion(self):
        def build(name, *args):
            if name == cfg.DELIVERY:
                raise RuntimeError("smoke failed")
            return name
        with patch.object(registry, "build_image", side_effect=build), patch.object(registry, "tag") as tag:
            with self.assertRaisesRegex(RuntimeError, "smoke failed"):
                registry.build_packages("fingerprint", "target")
            tag.assert_not_called()

    def test_only_exact_retention_package(self):
        files = {k:"0"*64 for k in registry.FILES}
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "retention-data.json"
            read = lambda: inputs.data_retention(path, registry.FILES)
            with self.assertRaises(RuntimeError):
                read()
            for digest, invalid in [("latest", files),("sha256:"+"a"*64, registry.FILES),
                                    ("sha256:"+"b"*64, dict(files, extra="0"*64))]:
                path.write_text(json.dumps(dict(digest=digest, files=invalid)))
                with self.assertRaises(RuntimeError):
                    read()
            digest = "sha256:"+"1"*64
            path.write_text(json.dumps(dict(digest=digest, files=files)))
            self.assertEqual(read(), (cfg.REGISTRY+"website-mirror@"+digest, files))

    @patch("website_release.verification.get")
    def test_marker_requires_consistent_role_flags_and_both_origins(self, get):
        proof = dict(version=1, branch="live", revision=BASE["revision"])
        headers = {"X-PCBC-Build":BASE["build"], "X-PCBC-Release":BASE["release"]}
        get.return_value = proof, headers
        self.assertEqual(verify.publication_state(), (BASE, None, False, False))
        headers["X-PCBC-Direct-Version"] = "2"
        with self.assertRaises(RuntimeError):
            verify.publication_state()
        headers["X-PCBC-Writer-Version"] = "2"
        self.assertEqual(verify.publication_state(), (BASE, "2", True, False))
        headers["X-PCBC-Publication-Frozen"] = "1"
        with self.assertRaises(RuntimeError):
            verify.publication_state()
        headers.pop("X-PCBC-Writer-Version")
        headers["X-PCBC-Direct-Version"] = "1"
        get.side_effect = [(proof, headers), (proof, {**headers, "X-PCBC-Release":"0"*64})]
        with self.assertRaises(RuntimeError):
            verify.publication_state()


class Freeze(unittest.TestCase):
    def setUp(self):
        for name in ["publication_state", "verify", "guard", "current", "set_job_mode", "latest", "launch",
                     "completed", "update"]:
            mock = patch.object(d, name)
            setattr(self, name, mock.start())
            self.addCleanup(mock.stop)
        self.old = {name:{"image":"before", "generation":1} for name in d.TARGETS}
        self.current.side_effect = self.old.get
        self.before = (BASE, "2", True, False)
        self.after = (FULL, "1", False, True)
        self.set_job_mode.side_effect = [{"generation":2}, {"generation":3}]
        self.launch.return_value = "recovery"
        self.finished = {"name":"recovery","completionStatus":"EXECUTION_SUCCEEDED"}
        self.completed.return_value = self.finished
        self.latest.side_effect = [{}, {}, self.finished]
        job = patch.object(d,"describe",return_value={})
        state = patch.object(d,"state",return_value={"generation":2})
        for mock in [job,state]:
            mock.start()
            self.addCleanup(mock.stop)
        self.profile = patch.object(d, "PROFILE", "data")
        self.profile.start()
        self.addCleanup(self.profile.stop)

    def prepare(self):
        return d.prepare_release("tip", self.old, BASE)

    def test_lost_hold_stops_install_restore_and_activation_even_when_ids_match(self):
        record = {"proof": BASE, "frozen": True}
        self.publication_state.return_value = (BASE,"1",True,False)
        for fn in [lambda: d.restore(record), lambda: d.rerender(record,"tip","next"),
                   lambda: d.install(self.old,dict.fromkeys(self.old,"new"),"tip",None,record)]:
            with patch.object(d,"tag"), self.assertRaisesRegex(RuntimeError,"publisher state"):
                fn()
        self.update.assert_not_called()
        self.launch.assert_not_called()

    def test_v2_materialized_on_old_images_then_pinned(self):
        self.publication_state.side_effect = [self.before]*3+[self.after]*2
        self.assertEqual(self.prepare(), FULL)
        self.verify.assert_called_once_with(FULL["revision"], BASE["build"])
        self.launch.assert_called_once_with()
        self.assertEqual(self.old[d.JOB]["generation"], 3)
        self.assertTrue(self.set_job_mode.call_args.kwargs["restore"])
        self.update.assert_not_called()

    def test_v1_enabled_held_before_deploy(self):
        self.publication_state.side_effect = [(BASE, "1", True, False)]*3+[(BASE, "1", False, True)]*2
        self.assertEqual(self.prepare(), BASE)
        self.launch.assert_called_once_with()

    def test_already_frozen_never_runs_recovery_twice(self):
        self.publication_state.return_value = (BASE,"1",False,True)
        self.assertEqual(self.prepare(), BASE)
        self.launch.assert_not_called()

    def test_first_deployment_requires_reader_and_enabled_cannot_downgrade(self):
        self.publication_state.return_value = (BASE,None,False,False)
        with self.assertRaises(RuntimeError):
            self.prepare()
        self.publication_state.return_value = (BASE,"1",False,False)
        self.assertEqual(self.prepare(), BASE)
        with patch.object(d,"PROFILE","full"):
            self.publication_state.return_value = self.before
            with self.assertRaises(RuntimeError):
                self.prepare()
        self.launch.assert_not_called()

    def test_changed_approval_prevents_launch(self):
        self.publication_state.side_effect = [self.before, self.after]
        with self.assertRaises(RuntimeError):
            self.prepare()
        self.launch.assert_not_called()

    def test_change_before_launch_restores_only_the_mode(self):
        self.latest.side_effect = [{}, {}, {}]
        self.publication_state.side_effect = [self.before, self.before, self.after]
        with self.assertRaisesRegex(RuntimeError, "Execution or approval changed"):
            self.prepare()
        self.assertTrue(self.set_job_mode.call_args.kwargs["restore"])
        self.launch.assert_not_called()
        self.update.assert_not_called()

    def test_rejected_launch_clears_temporary_mode_without_retry(self):
        self.publication_state.return_value = self.before
        self.latest.side_effect = [{}, {}, {}]
        self.launch.side_effect = d.RejectedLaunch()
        with self.assertRaises(d.RejectedLaunch):
            self.prepare()
        self.assertTrue(self.set_job_mode.call_args.kwargs["restore"])
        self.launch.assert_called_once_with()
        self.update.assert_not_called()

    def test_uncertain_launch_never_retries_or_changes_images(self):
        self.publication_state.return_value = self.before
        self.launch.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.prepare()
        self.launch.assert_called_once_with()
        self.update.assert_not_called()

    @patch("deploy.time.sleep")
    def test_different_revision_after_recovery_blocks_staging(self, sleep):
        self.publication_state.side_effect = [self.before]*3+[(dict(FULL,revision="0"*40),"1",False,True)]*25
        with self.assertRaisesRegex(RuntimeError, "Recovery changed"):
            self.prepare()
        self.update.assert_not_called()

    def test_reader_activation_preserves_the_full_writer(self):
        with patch.object(d, "PROFILE", "reader"):
            record = {"proof": BASE}
            self.publication_state.return_value = (FULL, "1", False, False)
            d.verify_activation(record, FULL["build"])
            for invalid in [(None, False, False), ("1", True, False), ("1", False, True), ("2", True, False)]:
                self.publication_state.return_value = (FULL, *invalid)
                with self.assertRaisesRegex(RuntimeError, "expected writer"):
                    d.verify_activation(record, FULL["build"])

    def test_verify_activation_requires_new_build_and_enabled_v1(self):
        record = {"proof":BASE}
        self.publication_state.return_value = self.after
        with self.assertRaises(RuntimeError):
            d.verify_activation(record, FULL["build"])
        self.publication_state.return_value = (FULL, "1", True, False)
        d.verify_activation(record, FULL["build"])


class JobMode(unittest.TestCase):
    def setUp(self):
        self.digest = "sha256:"+"e"*64
        self.resource = {
            "metadata":{"generation":1},
            "status":{"conditions":[{"type":"Ready","status":"True"}]},
            "spec":{"template":{"spec":{"template":{"spec":{
                "serviceAccountName":"run-publisher@pcbc-production.iam.gserviceaccount.com",
                "containers":[{"image":cfg.REGISTRY+"website-mirror@"+self.digest,"env":[
                    {"name":k,"value":v} for k,v in dict(CONTACT_MODE="production",WEBSITE_ORIGIN=cfg.APEX,
                                                         PUBLISHER_MODE="rebuild",MIRROR_BUILD=self.digest).items()
                ]}]
            }}}}}
        }
        self.prepared = copy.deepcopy(self.resource)
        self.prepared["metadata"]["generation"] = 2
        env = self.prepared["spec"]["template"]["spec"]["template"]["spec"]["containers"][0]["env"]
        env[2]["value"] = "recover"
        env.append({"name":"RECOVERY_RELEASE_ID","value":BASE["release"]})

    @patch("deploy.cloud")
    @patch("deploy.describe")
    def test_recover_then_restore_are_scoped(self, describe, cloud):
        old = d.state(d.JOB, copy.deepcopy(self.resource))
        describe.side_effect = [copy.deepcopy(v) for v in [self.resource,self.prepared,self.prepared,self.resource]]
        prepared = d.set_job_mode(old, BASE["release"])
        self.assertEqual(prepared["config"], old["config"])
        self.assertEqual(d.set_job_mode(prepared, BASE["release"], restore=True), old)
        self.assertEqual(cloud.call_count, 2)
        for change in cloud.call_args_list:
            self.assertEqual(change.args[:4], ("run","jobs","update",d.JOB))
        self.assertIn("--remove-env-vars=RECOVERY_RELEASE_ID", cloud.call_args.args)

    def test_wrong_pin_and_leaked_recovery_config_rejected(self):
        with self.assertRaises(RuntimeError):
            d.state(d.JOB, copy.deepcopy(self.prepared),recovery_id="e"*64)
        with self.assertRaises(RuntimeError):
            d.state(d.JOB, copy.deepcopy(self.prepared))


if __name__ == "__main__":
    unittest.main()
