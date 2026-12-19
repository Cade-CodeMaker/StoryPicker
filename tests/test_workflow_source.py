import copy
import json
import unittest
from pathlib import Path

import server


class WorkflowSourceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.templates = {
            label: json.loads(Path(path).read_text(encoding="utf-8"))
            for label, path in (("原生", "comfy/workflow.json"),
                                ("加速", "comfy/workflow-fast.json"))
        }

    def test_generated_fields_do_not_change_source(self):
        for label, template in self.templates.items():
            workflow = copy.deepcopy(template["workflow"])
            workflow["1360"]["inputs"]["prompt"] = "new prompt"
            workflow["1359"]["inputs"]["prompt"] = "new negative prompt"
            workflow["1526"]["inputs"]["seed"] = 42
            workflow["7"]["inputs"]["width"] = 512
            self.assertEqual(server.workflow_source(workflow, self.templates), label)

    def test_generation_details_preserve_text_and_follow_conditioning(self):
        for template in self.templates.values():
            workflow = copy.deepcopy(template["workflow"])
            workflow["1360"]["inputs"]["prompt"] = "short\n  prompt"
            details = server.generation_details(workflow)
            texts = {p["label"]: p["text"] for p in details["prompts"]}
            self.assertEqual(texts["正向提示词 · #1360"], "short\n  prompt")
            self.assertEqual(texts["负向提示词 · #5"], workflow["5"]["inputs"]["text"])
            sampler = next(node for node in workflow.values() if node["class_type"] == "KSampler")
            self.assertIn(["步数", sampler["inputs"]["steps"]], details["params"])
        self.assertEqual(server.generation_details(None), {"params": [], "prompts": []})

    def test_unknown_and_ambiguous_workflows(self):
        self.assertEqual(server.workflow_source(None, self.templates), "未知")
        workflow = copy.deepcopy(self.templates["原生"]["workflow"])
        workflow["19"]["class_type"] = "OtherSampler"
        self.assertEqual(server.workflow_source(workflow, self.templates), "未知")
        template = self.templates["原生"]
        self.assertEqual(server.workflow_source(template["workflow"], {"原生": template, "加速": template}), "未知")


if __name__ == "__main__":
    unittest.main()
