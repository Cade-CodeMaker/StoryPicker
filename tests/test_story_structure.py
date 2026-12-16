import json
import unittest

import story_structure as structure
from story_files import new_story


class StoryStructureTest(unittest.TestCase):
    def test_identity_survives_moves_and_renames(self):
        data = new_story()
        first = structure.insert_act(data, "第一幕")
        second = structure.insert_act(data, "第二幕")
        shot = structure.insert_shot(data, first["id"], {"title": "画面", "form": "Caption", "raw_prompt": ""})
        shot_id = shot["id"]
        structure.move_shot(data, shot_id, second["id"], 0)
        structure.move_act(data, second["id"], 0)
        structure.update_act(data, second["id"], "新名称")
        self.assertEqual(structure.find_shot(data, shot_id), (second, shot))
        self.assertEqual(data["acts"][0]["id"], second["id"])
        structure.delete_act(data, first["id"])
        structure.validate(data)

    def test_nonempty_act_cannot_be_deleted(self):
        data = {"acts": []}
        act = structure.insert_act(data, "幕")
        shot = structure.insert_shot(data, act["id"], {})
        with self.assertRaises(ValueError):
            structure.delete_act(data, act["id"])
        structure.delete_shot(data, shot["id"])
        structure.delete_act(data, act["id"])
        self.assertEqual(data["acts"], [])

    def test_caption_wrapper_keeps_paragraphs_in_prompt_view(self):
        data = new_story()
        act = structure.insert_act(data, "幕")
        raw = json.dumps({"caption": "First line.\n\nSecond line."}, ensure_ascii=False)
        structure.insert_shot(data, act["id"], {
            "title": "画面", "form": "Caption", "raw_prompt": raw,
        })
        shot = structure.shots(data)[0]
        self.assertEqual(shot["prompt"], "First line.\n\nSecond line.")
        self.assertEqual(shot["raw_prompt"], raw)

    def test_invalid_move_does_not_change_data(self):
        data = {"acts": []}
        act = structure.insert_act(data, "幕")
        shot = structure.insert_shot(data, act["id"], {})
        with self.assertRaises(ValueError):
            structure.move_shot(data, shot["id"], act["id"], 2)
        self.assertEqual(act["shots"], [shot])


if __name__ == "__main__":
    unittest.main()
