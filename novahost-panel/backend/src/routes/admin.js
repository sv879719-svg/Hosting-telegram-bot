const router = require('express').Router();
const { auth, adminOnly } = require('../middleware/auth');
const User = require('../models/User');
const Deployment = require('../models/Deployment');
const Plan = require('../models/Plan');
const Payment = require('../models/Payment');
const AuditLog = require('../models/AuditLog');
const pm = require('../services/processManager');

router.use(auth, adminOnly);

router.get('/stats', async (req, res) => {
  const [users, deps, approved] = await Promise.all([
    User.countDocuments(),
    Deployment.countDocuments(),
    Payment.find({ status: 'approved' }),
  ]);
  const revenue = approved.reduce((s, p) => s + (Number(p.amountINR) || 0), 0);
  res.json({
    users,
    deployments: deps,
    paidPayments: approved.length,
    revenueINR: revenue,
    activeNow: 0,
  });
});

router.get('/users', async (req, res) => {
  const q = req.query.q ? { email: new RegExp(req.query.q, 'i') } : {};
  res.json(await User.find(q).select('-passwordHash -otp').sort('-createdAt').limit(200));
});

router.post('/users/:id/ban',     async (req,res)=>{ await User.findByIdAndUpdate(req.params.id,{banned:true}); await AuditLog.create({actor:req.user.email,action:'ban',target:req.params.id}); res.json({ok:true}); });
router.post('/users/:id/unban',   async (req,res)=>{ await User.findByIdAndUpdate(req.params.id,{banned:false}); res.json({ok:true}); });
router.post('/users/:id/balance', async (req,res)=>{ await User.findByIdAndUpdate(req.params.id,{$inc:{balance:Number(req.body.delta)||0}}); res.json({ok:true}); });
router.post('/users/:id/premium', async (req,res)=>{ await User.findByIdAndUpdate(req.params.id,{premium:!!req.body.premium}); res.json({ok:true}); });
router.delete('/users/:id',       async (req,res)=>{ await User.findByIdAndDelete(req.params.id); res.json({ok:true}); });

router.get('/deployments', async (req,res) => {
  const list = await Deployment.find().populate('user','email').sort('-createdAt').limit(200);
  res.json(list.map(d => ({...d.toObject(), running: pm.isRunning(d._id)})));
});

router.post('/deployments/:id/stop',    async (req,res)=>res.json(await pm.stop(req.params.id)));
router.post('/deployments/:id/restart', async (req,res)=>res.json(await pm.restart(req.params.id)));

router.get('/plans', async (req,res) => res.json(await Plan.find()));
router.post('/plans', async (req,res) => res.json(await Plan.create(req.body)));
router.put('/plans/:id', async (req,res) => res.json(await Plan.findByIdAndUpdate(req.params.id, req.body, {new:true})));
router.delete('/plans/:id', async (req,res) => { await Plan.findByIdAndDelete(req.params.id); res.json({ok:true}); });

router.get('/payments', async (req,res) => res.json(await Payment.find().populate('user','email').populate('plan','name').sort('-createdAt').limit(200)));
router.post('/payments/:id/approve', async (req,res) => {
  const p = await Payment.findById(req.params.id).populate('plan');
  if (!p) return res.status(404).end();
  await Payment.findByIdAndUpdate(req.params.id, { status: 'approved', adminNote: req.body.note });
  if (p.plan) {
    await User.findByIdAndUpdate(p.user, {
      plan: p.plan._id, premium: true,
      planExpiresAt: new Date(Date.now() + (p.plan.durationDays||30)*86400000),
    });
  }
  res.json({ok:true});
});
router.post('/payments/:id/reject', async (req,res) => {
  await Payment.findByIdAndUpdate(req.params.id, { status:'rejected', adminNote:req.body.note });
  res.json({ok:true});
});

router.get('/logs', async (req,res) => res.json(await AuditLog.find().sort('-at').limit(200)));

router.post('/broadcast', async (req,res) => {
  const { sendBroadcast } = require('../bot/telegramBot');
  await sendBroadcast(req.body.message);
  res.json({ok:true});
});

module.exports = router;
