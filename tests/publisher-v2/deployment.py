"""No Docker or cloud calls. Run with python3 -I -B tests/publisher-v2/deployment.py."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "google"))
import deploy as d
import website_release as cfg
from website_release import cutover, verification as verify, registry, package_inputs as inputs

BASE = dict(revision="a"*40, release="b"*64, build="c"*64)
FULL = dict(BASE, release="d"*64)
STAMP = "2026-12-29T18:00:00.123456Z"
ACTIVATE = ["collections-activate", BASE["build"], FULL["release"], STAMP, "1"*64]
INSPECTION = dict(build=BASE["build"], sourceSha=BASE["revision"], releaseId=BASE["release"], storage=3,
                  migration=dict(build=BASE["build"], releaseId=FULL["release"], updateTime=STAMP,
                                 planSha="1"*64, activatedRelease=BASE["release"]))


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
            cmd = inputs.docker_build(reader, "offline", BASE["build"], "verified-digest")
            self.assertEqual(cmd[cmd.index("--cache-from")+1], "verified-digest")
            self.assertIn("BUILDKIT_INLINE_CACHE=1", cmd)
            self.assertIn("NODE_IMAGE=mirror.gcr.io/library/node:22-bookworm-slim", cmd)
            self.assertEqual("WEBSITE_BUILD="+BASE["build"] in cmd, profile != "full")
        with self.assertRaises(RuntimeError):
            cfg.release_targets("shadow-reader")

    @patch.dict(d.os.environ, {"RELEASE_ID":"12345678-1111-2222-3333-123456789012"})
    @patch("website_release.registry.subprocess.run")
    @patch("website_release.registry.run")
    def test_image_tag_includes_trigger_build_and_returns_only_a_digest(self, run, build):
        repo = cfg.REGISTRY + "phase7-site"
        expected = repo + ":main-" + BASE["revision"] + "-" + d.os.environ["RELEASE_ID"]
        digest = "sha256:" + "a"*64
        run.side_effect = ["", "digest: " + digest]
        image = registry.build_image(cfg.READER, BASE["build"], BASE["revision"], "prior-digest")
        self.assertIn(expected, build.call_args.args[0])
        self.assertIn("--network=none", run.call_args_list[0].args)
        self.assertIn(expected, run.call_args_list[0].args)
        run.assert_called_with("docker", "push", expected)
        self.assertEqual(image, repo + "@" + digest)

    def test_only_independent_packages_overlap(self):
        old = {n: {"image": "previous-" + n} for n in cfg.TARGETS}
        barrier = threading.Barrier(3, timeout=5)
        def build(name, fingerprint, target, cache):
            barrier.wait()
            self.assertEqual(cache, "previous-" + name)
            self.assertEqual((fingerprint, target), ("fingerprint", "target"))
            return "image-" + name
        with patch.object(registry, "build_image", side_effect=build) as worker, patch.object(registry, "tag") as tag:
            images = registry.build_packages("fingerprint", "target", old)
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
        old = {n: {"image": "previous-" + n} for n in cfg.TARGETS}
        def build(name, *args):
            if name == cfg.DELIVERY:
                raise RuntimeError("smoke failed")
            return name
        with patch.object(registry, "build_image", side_effect=build), patch.object(registry, "tag") as tag:
            with self.assertRaisesRegex(RuntimeError, "smoke failed"):
                registry.build_packages("fingerprint", "target", old)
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

    @patch("website_release.verification.get")
    def test_old_reader_is_allowed_only_before_migration_and_both_origins_must_agree(self, get):
        proof = dict(version=1, branch="live", revision=BASE["revision"])
        old = {"X-PCBC-Build":BASE["build"], "X-PCBC-Release":BASE["release"],
               "X-PCBC-Direct-Version":"1", "X-PCBC-Writer-Version":"2"}
        capable = {**old, "X-PCBC-Storage-Capability":"3"}
        active = {**capable, "X-PCBC-Storage-Format":"3"}
        get.return_value = proof, old
        self.assertEqual(verify.proof(), BASE)
        with self.assertRaisesRegex(RuntimeError, "does not support"):
            verify.publication_state(compatible=True)
        get.return_value = proof, active
        self.assertEqual(verify.proof(), dict(BASE, storageFormat="3"))
        for other in [capable, {**old, "X-PCBC-Storage-Format":"3"}, {**active, "X-PCBC-Storage-Format":"4"}]:
            get.side_effect = [(proof, active), (proof, other)]
            with self.assertRaises(RuntimeError):
                verify.proof()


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

    def test_normal_deploy_cannot_convert_or_downgrade_storage(self):
        for before, after in [(BASE, dict(FULL, storageFormat="3")), (dict(BASE, storageFormat="3"), FULL)]:
            self.publication_state.return_value = (after, "1", True, False)
            with self.assertRaisesRegex(RuntimeError, "changed storage"):
                d.verify_activation({"proof":before}, FULL["build"])
        with patch.object(d, "PROFILE", "reader"):
            self.publication_state.return_value = (dict(BASE, storageFormat="3"), "1", False, False)
            with self.assertRaisesRegex(RuntimeError, "downgrade"):
                d.prepare_release("tip", self.old, self.publication_state.return_value[0])
        self.launch.assert_not_called()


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

    def test_migration_settings_are_exclusive_to_exact_operator_operation(self):
        expected = d.state(d.JOB, copy.deepcopy(self.resource))
        extras = {"COLLECTION_HOLD":"a"*64}
        container = self.resource["spec"]["template"]["spec"]["template"]["spec"]["containers"][0]
        container["env"].append({"name":"COLLECTION_HOLD","value":"a"*64})
        self.assertEqual(d.state(d.JOB, copy.deepcopy(self.resource), collection_env=extras), expected)
        for wrong in [None, {"COLLECTION_HOLD":"b"*64}, dict(extras, COLLECTION_BUILD=BASE["build"])]:
            with self.assertRaisesRegex(RuntimeError, "migration settings"):
                d.state(d.JOB, copy.deepcopy(self.resource), collection_env=wrong)

    @patch.dict(d.os.environ, {"CLOUDSDK_AUTH_ACCESS_TOKEN":"offline"}, clear=True)
    @patch("website_release.cutover.run")
    def test_local_freeze_arms_only_the_held_job_and_activation_restores_it(self, run):
        driver = Mock(RejectedLaunch=d.RejectedLaunch)
        original = d.state(d.JOB, copy.deepcopy(self.resource))
        driver.current.return_value = original
        driver.describe.side_effect = lambda name: copy.deepcopy(self.resource)
        driver.prepare_release.return_value = FULL
        before = (BASE, "2", True, False)
        frozen = (FULL, "1", False, True)
        after = (dict(BASE, storageFormat="3"), "1", True, False)
        driver.publication_state.side_effect = [before, frozen, frozen, frozen, after]
        driver.launch.return_value = "execution-1"
        result = dict(name="execution-1", completionStatus="EXECUTION_SUCCEEDED", completionTimestamp=STAMP)
        driver.completed.return_value = result
        driver.latest.side_effect = [{}, {}, result, result, result, result]
        driver.wait_for.side_effect = lambda fn: fn()
        checkout = ["", "a"*40, BASE["build"]]
        run.side_effect = checkout + (checkout + [json.dumps(INSPECTION)])*2
        env = self.resource["spec"]["template"]["spec"]["template"]["spec"]["containers"][0]["env"]
        def update(*args):
            self.assertEqual(args[:5], ("run", "jobs", "update", d.JOB, "--region="+d.REGION))
            for arg in args[5:]:
                flag, keys = arg.split("=", 1)
                if flag == "--remove-env-vars":
                    env[:] = [entry for entry in env if entry["name"] not in keys.split(",")]
                else:
                    self.assertEqual(flag, "--update-env-vars")
                    for pair in keys.split(","):
                        key, value = pair.split("=")
                        env.append(dict(name=key, value=value))
            self.resource["metadata"]["generation"] += 1
        driver.cloud.side_effect = update
        # Service calls exercise the full group check with the fixture's
        # original normalized state. The job uses real setting validation.
        def normalize(name, resource, **kwargs):
            return d.state(name, resource, **kwargs) if name == d.JOB else original
        with patch("website_release.cutover.state", side_effect=normalize):
            cutover.operate(driver, ["collections-freeze", BASE["build"], BASE["release"]])
            self.assertEqual(env[-1]["name"], "COLLECTION_HOLD")
            driver.launch.assert_not_called()
            cutover.operate(driver, ACTIVATE)
            driver.publication_state.side_effect = [after, after]
            cutover.operate(driver, ACTIVATE)
        driver.launch.assert_called_once_with()
        self.assertEqual(driver.cloud.call_count, 3)
        self.assertEqual(d.state(d.JOB, self.resource), dict(original, generation=4))


class CollectionHandoff(unittest.TestCase):
    def setUp(self):
        self.driver = Mock(RejectedLaunch=d.RejectedLaunch)
        self.args = ACTIVATE
        self.pins = cutover.arguments(self.args)[3]
        self.group = {k:dict(image="before", config=k, generation=5) for k in d.TARGETS}
        self.lock = cutover.hold("target", FULL, self.group)
        self.original = (FULL, "1", False, True)
        self.success = (dict(BASE, storageFormat="3"), "1", True, False)
        self.driver.publication_state.side_effect = [self.original, self.success]
        self.driver.wait_for.side_effect = lambda fn: fn()
        self.driver.launch.return_value = "mirror-1"
        self.result = dict(name="mirror-1", completionStatus="EXECUTION_SUCCEEDED")
        self.driver.completed.return_value = self.result
        self.driver.latest.side_effect = [{}, {}, self.result, self.result]
        inspection = patch.object(cutover, "run", return_value=json.dumps(INSPECTION))
        self.inspection = inspection.start()
        self.addCleanup(inspection.stop)
        for name in ("configure", "check_group"):
            mock = patch.object(cutover, name)
            setattr(self, name, mock.start())
            self.addCleanup(mock.stop)

    def finish(self):
        cutover.finish(self.driver, "target", self.group, FULL, self.lock, self.pins)

    def test_record_handoff_requires_both_the_new_marker_and_the_matching_receipt(self):
        frozen = dict(FULL, storageFormat="3")
        active = dict(BASE, storageFormat="3", recordVersion="1")
        pins = cutover.arguments(["records-activate", *self.args[1:]])[3]
        self.assertEqual(pins, dict(self.pins, COLLECTION_RECORDS="1"))
        self.driver.publication_state.side_effect = [(frozen, "1", False, True), (active, "1", True, False)]
        inspection = dict(INSPECTION, recordVersion=1, contentRevision="e"*64, readRoot="f"*64,
                          migration=dict(INSPECTION["migration"], baseline=BASE["revision"],
                                         contentRevision="e"*64, readRoot="f"*64))
        self.inspection.return_value = json.dumps(inspection)
        cutover.finish(self.driver, "target", self.group, frozen, self.lock, pins)
        self.inspection.assert_called_with("node", "google/inspect-collections.mjs", "records-verify")
        self.configure.assert_called_with(self.driver, self.group, pins, {})
        self.driver.launch.assert_called_once_with()
        with self.assertRaises(RuntimeError):
            cutover.verify_receipt(self.success[0], pins)
        inspection["migration"]["readRoot"] = "e"*64
        self.inspection.return_value = json.dumps(inspection)
        with self.assertRaises(RuntimeError):
            cutover.verify_receipt(active, pins)

    def test_record_abort_preserves_previous_storage_and_unfreezes_only(self):
        frozen = dict(FULL, storageFormat="3")
        self.driver.publication_state.side_effect = [(frozen, "1", False, True), self.success]
        cutover.finish(self.driver, "target", self.group, frozen, self.lock, {})
        self.inspection.assert_not_called()
        self.configure.assert_called_once_with(self.driver, self.group, self.lock, {})

    def test_hold_binds_frozen_generation_group_and_checkout(self):
        self.group[d.JOB]["generation"] += 1
        self.assertEqual(cutover.hold("target", FULL, self.group), self.lock)
        self.assertNotEqual(cutover.hold("target", BASE, self.group), self.lock)
        self.assertNotEqual(cutover.hold("new", FULL, self.group), self.lock)
        for key in ("image", "config"):
            changed = {**self.group, d.JOB:dict(self.group[d.JOB], **{key:"changed"})}
            self.assertNotEqual(cutover.hold("target", FULL, changed), self.lock)
        self.group[d.READER]["generation"] += 1
        self.assertNotEqual(cutover.hold("target", FULL, self.group), self.lock)

    def test_pins_are_exact_and_cannot_inject_cloud_run_settings(self):
        self.assertEqual(self.pins, dict(COLLECTION_BUILD=self.args[1], COLLECTION_RELEASE=self.args[2],
                                        COLLECTION_UPDATE_TIME=self.args[3], COLLECTION_PLAN_SHA=self.args[4]))
        for bad in [self.args[:-1], self.args + ["extra"], self.args[:3] + ["now,WRONG=1", self.args[4]],
                    self.args[:-1] + ["X"*64], ["other", *self.args[1:3]]]:
            with self.assertRaises(RuntimeError):
                cutover.arguments(bad)

    @patch.dict(d.os.environ, {"GITHUB_ACTIONS":"true"}, clear=True)
    @patch.object(sys, "argv", ["deploy.py", *ACTIVATE])
    @patch("deploy.cloud", return_value="offline-token")
    @patch("deploy.HTTPSConnection")
    def test_local_operator_identity_cannot_replace_release_credentials(self, connect, cloud):
        with self.assertRaisesRegex(RuntimeError, "operator only"):
            d.main()
        with self.assertRaisesRegex(RuntimeError, "credentials"):
            d.launch()
        cloud.assert_not_called()
        connect.assert_not_called()
        del d.os.environ["GITHUB_ACTIONS"]
        with patch.dict(d.os.environ, {"RELEASE_ID":"cloud-build"}):
            with self.assertRaisesRegex(RuntimeError, "operator only"):
                d.main()
            with self.assertRaisesRegex(RuntimeError, "credentials"):
                d.launch()
            cloud.assert_not_called()
        response = connect.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"metadata":{"name":"website-mirror-operator"}}'
        self.assertEqual(d.launch(), "website-mirror-operator")
        cloud.assert_called_once_with("auth", "print-access-token")
        self.assertNotIn("CLOUDSDK_AUTH_ACCESS_TOKEN", d.os.environ)

    def test_success_verifies_storage_and_clears_only_migration_settings(self):
        self.finish()
        self.driver.launch.assert_called_once_with()
        self.driver.verify.assert_called_once_with(BASE["revision"], BASE["build"])
        self.assertEqual([call.args[-2:] for call in self.configure.call_args_list],
                         [(self.lock, self.pins), (self.pins, {})])
        self.inspection.assert_called_once_with("node", "google/inspect-collections.mjs", "verify")

    def test_reconciliation_requires_the_receipt_and_exact_success_without_replaying(self):
        execution = d.JOB + "-done"
        self.result.update(name=execution, completionTimestamp=STAMP)
        self.driver.latest.side_effect = None
        self.driver.latest.return_value = self.result
        self.driver.publication_state.side_effect = [self.success]
        with patch.object(cutover, "runtime", return_value=(self.group, self.pins)):
            with self.assertRaisesRegex(RuntimeError, "exact successful execution"):
                cutover.reconcile(self.driver, self.success, self.pins, d.JOB + "-other")
            bad = dict(self.pins, COLLECTION_PLAN_SHA="0"*64)
            with self.assertRaisesRegex(RuntimeError, "receipt"):
                cutover.reconcile(self.driver, self.success, bad, execution)
            self.configure.assert_not_called()
            cutover.reconcile(self.driver, self.success, self.pins, execution)
        self.configure.assert_called_once_with(self.driver, self.group, self.pins, {})
        self.driver.launch.assert_not_called()

    def test_abort_unfreezes_legacy_storage_without_conversion(self):
        self.pins = {}
        self.driver.publication_state.side_effect = [self.original, (FULL, "1", True, False)]
        self.finish()
        self.driver.guard.assert_not_called()
        self.configure.assert_called_once_with(self.driver, self.group, self.lock, {})

    def test_prelaunch_drift_or_rejection_reinstates_hold(self):
        self.driver.publication_state.side_effect = [self.success]
        self.driver.latest.side_effect = [{}, {}]
        with self.assertRaisesRegex(RuntimeError, "changed"):
            self.finish()
        self.driver.launch.assert_not_called()
        self.assertEqual(self.configure.call_args.args[-2:], (self.pins, self.lock))
        self.driver.publication_state.side_effect = [self.original]
        self.driver.latest.side_effect = [{}, {}, {}]
        self.driver.launch.side_effect = d.RejectedLaunch()
        with self.assertRaises(d.RejectedLaunch):
            self.finish()
        self.assertEqual(self.configure.call_args.args[-2:], (self.pins, self.lock))

    def test_unknown_submission_never_retries_or_disarms_job(self):
        self.driver.launch.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.finish()
        self.driver.launch.assert_called_once_with()
        self.configure.assert_called_once_with(self.driver, self.group, self.lock, self.pins)

    def test_wrong_storage_after_execution_does_not_replay(self):
        self.driver.publication_state.side_effect = [self.original, (FULL, "1", True, False)]
        with self.assertRaisesRegex(RuntimeError, "expected storage"):
            self.finish()
        self.driver.launch.assert_called_once_with()
        self.configure.assert_called_once_with(self.driver, self.group, self.lock, self.pins)

    def test_failed_execution_reinstates_hold_only_on_unchanged_pointer(self):
        self.result["completionStatus"] = "EXECUTION_FAILED"
        for marker in (self.success, self.original):
            self.configure.reset_mock()
            self.driver.publication_state.side_effect = [self.original, marker]
            self.driver.latest.side_effect = [{}, {}, self.result]
            with self.assertRaisesRegex(RuntimeError, "reconcile"):
                self.finish()
            self.assertEqual(self.configure.call_count, 2 if marker == self.original else 1)

if __name__ == "__main__":
    unittest.main()
