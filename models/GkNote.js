const mongoose = require('mongoose');

const GkNoteSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true },
  category: { type: String, default: 'General Awareness', trim: true },
  summary: { type: String, default: '', trim: true },
  content: { type: String, required: true },
  active: { type: Boolean, default: true, index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

module.exports = mongoose.model('GkNote', GkNoteSchema);
